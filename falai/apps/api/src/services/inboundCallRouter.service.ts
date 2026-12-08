/**
 * Encaminhamento de chamadas de entrada do motor Asterisk nativo (secção 6 do
 * plano do webphone). Antes disto, nada tratava o evento que o dialplan
 * entrega a Stasis(falai,inbound,${EXTEN}) — a chamada nunca tocava em lado
 * nenhum. Destinos suportados: EXTENSION, GROUP (toca em todos os membros) e
 * IVR (menu de voz — ver secção IVR abaixo). AI_AGENT fica no fallback de
 * "sem rota".
 *
 * "Ring group": toca em simultâneo no endpoint de hardphone e no de webphone
 * da mesma extensão (ver asteriskNaming.ts); quem atender primeiro entra na
 * bridge com o canal do trunk, o outro é desligado.
 *
 * REGISTO E COBRANÇA
 * O encaminhamento não passava pela tabela Call, por isso as chamadas que
 * entram por um trunk de peering não apareciam em lado nenhum e não eram
 * cobradas. Agora abre-se a linha assim que se sabe o tenant e fecha-se no
 * evento terminal do canal do trunk, cobrando o tempo de conversa ao preço do
 * plano — o mesmo padrão "regista e cobra de uma só vez, sem reservas" do
 * webphoneCdr.service.ts.
 */
import { maybeAutoAudit } from "./qaAi.service.js";
import type { AsteriskAdapter } from "@falai/providers";
import { extensionEndpointId, extensionWebEndpointId, holdMusicClass } from "@falai/providers";
import type { CallEvent } from "@falai/shared";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { prisma } from "@falai/db";
import { resolveInboundGlobal, resolveInboundForTenant } from "./callRouting.service.js";
import {
  startCallRecording,
  stopCallRecording,
  saveFinishedRecording,
} from "./callRecording.service.js";
import { crmUrlForTenant } from "./tenantHost.js";
import { notifyMissedCall } from "./missedCallSms.service.js";
import {
  answerLeg,
  classifyLegCause,
  closeLegs,
  endLeg,
  mergeOutcomes,
  openLegs,
  type LegTarget,
} from "./callLegs.service.js";
import type { CallLegOutcome } from "@falai/db";
import { busyExtensionIds } from "./callTyping.service.js";
import { findContactIdForCaller } from "./callerLookup.service.js";
import { agentUserOfExtension, csatPrompt, csatThanksPrompt, recordVoiceCsat, sendSmsCsat, tenantCsatConfig } from "./csat.service.js";
import { agentOf } from "./quality.service.js";
import { activeConnection } from "./helpdesk/sync.js";
import { createTicket } from "./tickets.service.js";
import {
  callbackBusyExtensionIds,
  dispatchCallbacks,
  queueOfferPrompt,
  queueThanksPrompt,
  requestCallback,
  tenantQueueConfig,
  type QueueConfig,
} from "./callQueue.service.js";
import {
  computeCallCost,
  effectivePrice,
  isInternalNumber,
  reserveBalance,
  type PriceConfig,
} from "./billing.service.js";

const RING_TIMEOUT_SECS = 25;

type InboundEvent = Extract<CallEvent, { type: "INBOUND_CALL_STARTED" }>;
interface Dest { destType: string; destValue: string }

/**
 * Linha por onde a chamada entrou (nome da rota de entrada + número marcado).
 * Vai no INVITE (X-Falai-Line) para o agente que está em várias linhas saber
 * qual está a atender. Fica preso ao evento para sobreviver ao IVR e à fila.
 */
const lineOf = new WeakMap<InboundEvent, string>();

/**
 * Chamadas de entrada que chegaram mesmo a tocar numa extensão.
 *
 * Serve o SMS de chamada não atendida: quem desliga ainda dentro do menu do IVR
 * não "ficou sem resposta" — ninguém era suposto atendê-lo ainda —, e mandar-lhe
 * uma mensagem a pedir desculpa seria errado (e pago).
 */
const rangExtension = new Set<string>();

/**
 * Pernas de cada chamada de entrada que chegou a tocar em extensões, pelo id do
 * canal do trunk. Quando quem liga desliga, as extensões ainda a tocar (ou a
 * que atendeu) têm de ser desligadas por nós — sem isto o webphone continuava
 * a tocar para uma chamada que já não existia.
 */
interface InboundLegs {
  bridgeId: string;
  ringing: string[];
  answered?: string;
  stopHold: () => Promise<unknown>;
  // Para a supervisão (melhoria 4) — ver activeInboundCalls().
  tenantId: string;
  callId: string | null;
  groupId: string | null;
  answeredExtensionId?: string;
  answeredAt?: Date;
  /** Extensões ainda a tocar — a fila não lhes entrega outra chamada. */
  ringingExt: Set<string>;
}
const legsByCaller = new Map<string, InboundLegs>();

/** Chamada de entrada em conversa, vista pela supervisão. */
export interface ActiveInboundCall {
  tenantId: string;
  callId: string;
  callerChannelId: string;
  agentChannelId: string;
  bridgeId: string;
  groupId: string | null;
  agentExtensionId: string;
  answeredAt: Date;
}

/**
 * Chamadas de entrada já atendidas e ainda em curso (só leitura). É daqui que a
 * supervisão tira o canal do agente e a bridge da conversa.
 * ponytail: estado em memória — uma só instância da API; com várias, passar para Redis.
 */
export function activeInboundCalls(tenantId?: string): ActiveInboundCall[] {
  const out: ActiveInboundCall[] = [];
  for (const [callerChannelId, l] of legsByCaller) {
    if (!l.answered || !l.callId || !l.answeredExtensionId || !l.answeredAt) continue;
    if (tenantId && l.tenantId !== tenantId) continue;
    out.push({
      tenantId: l.tenantId,
      callId: l.callId,
      callerChannelId,
      agentChannelId: l.answered,
      bridgeId: l.bridgeId,
      groupId: l.groupId,
      agentExtensionId: l.answeredExtensionId,
      answeredAt: l.answeredAt,
    });
  }
  return out;
}
/** Extensão que atendeu → canal do trunk: se o agente desliga, cai quem liga. */
const callerByAgent = new Map<string, string>();

async function releaseCallerLegs(callerId: string, asterisk: AsteriskAdapter): Promise<void> {
  const legs = legsByCaller.get(callerId);
  if (!legs) return;
  legsByCaller.delete(callerId);
  if (legs.answered) callerByAgent.delete(legs.answered);
  await legs.stopHold();
  await Promise.all([...legs.ringing, ...(legs.answered ? [legs.answered] : [])].map((id) => asterisk.hangup(id).catch(() => {})));
  await asterisk.destroyBridge(legs.bridgeId).catch(() => {});
}

export function registerInboundCallRouter(
  onCallEvent: (handler: (event: CallEvent) => Promise<void>) => void,
  asterisk: AsteriskAdapter,
  fastify: FastifyInstance,
  log: FastifyBaseLogger
): void {
  onCallEvent(async (event) => {
    // O canal do trunk morreu: é aqui — e só aqui — que a chamada de entrada se
    // fecha e se cobra. CALL_FAILED chega quando o canal nunca chegou a estar
    // "Up"; para uma chamada de entrada isso não acontece (atendemo-la nós à
    // entrada), mas trata-se na mesma para o registo não ficar pendurado.
    if (event.type === "CALL_ENDED" || event.type === "CALL_FAILED") {
      // O agente desligou: desliga-se também quem ligou (ficava em silêncio).
      // Com inquérito de satisfação por voz, fica em linha para o responder.
      const caller = callerByAgent.get(event.providerCallId);
      if (caller) {
        callerByAgent.delete(event.providerCallId);
        if (await startCsat(caller, asterisk, log)) return;
        await asterisk.hangup(caller).catch(() => {});
        return;
      }
      endIvr(event.providerCallId);
      endCsat(event.providerCallId);
      await leaveQueue(event.providerCallId, asterisk);
      // Quem ligou desligou: cancela os toques / desliga o agente.
      await releaseCallerLegs(event.providerCallId, asterisk);
      // O inquérito não se cobra: a conversa acabou quando o agente desligou.
      const endedAt = event.type === "CALL_ENDED" ? event.endedAt : new Date();
      const cutoff = csatCutoff.get(event.providerCallId);
      csatCutoff.delete(event.providerCallId);
      await closeInboundCall(event.providerCallId, cutoff && cutoff < endedAt ? cutoff : endedAt, asterisk, fastify, log);
      return;
    }
    // A gravação fecha depois da chamada e sem canal associado — liga-se à
    // linha da tabela Call pelo nome do ficheiro.
    if (event.type === "RECORDING_FINISHED") {
      await saveFinishedRecording(event.recordingName, event.format, log);
      await maybeAutoAudit(fastify, event.recordingName, log).catch((err) => log.error({ err }, "qa_ai.auto_failed"));
      return;
    }
    if (event.type === "RECORDING_FAILED") {
      log.error(
        { recordingName: event.recordingName, reason: event.reason },
        "inbound_call_router.recording_failed"
      );
      return;
    }
    if (event.type === "DTMF") {
      const cs = csatSessions.get(event.providerCallId);
      if (cs) {
        await onCsatDigit(cs, event.digit, asterisk, log);
        return;
      }
      const q = queue.get(event.providerCallId);
      if (q) {
        await onQueueDigit(q, event.digit, asterisk, log);
        return;
      }
      const s = ivrSessions.get(event.providerCallId);
      if (s) await onIvrDigit(s, event.digit, asterisk, log);
      return;
    }
    if (event.type === "PROMPT_FINISHED") {
      const cs = csatSessions.get(event.providerCallId);
      if (cs && event.playbackId === cs.playbackId) {
        // Fim do agradecimento: desliga. Fim da pergunta: espera pela tecla.
        if (cs.thanking) await hangupCsat(cs, asterisk);
        else armCsatTimeout(cs, asterisk);
        return;
      }
      const q = queue.get(event.providerCallId);
      if (q && event.playbackId === q.offering) {
        // Fim da oferta de callback: volta a música; o 1 continua a valer.
        q.offering = undefined;
        await q.hold.start().catch(() => {});
        return;
      }
      if (callbackThanks.get(event.providerCallId) === event.playbackId) {
        await endAfterCallback(event.providerCallId, asterisk);
        return;
      }
      const s = ivrSessions.get(event.providerCallId);
      // Só o fim da saudação actual arma a espera: um playback cortado a meio
      // (repetição) também gera PROMPT_FINISHED, com o id antigo. O fim das
      // boas-vindas não arma nada: passa à saudação das opções.
      if (s && event.playbackId === s.playbackId) {
        if (s.welcome) await playGreeting(s, asterisk, log);
        else armIvrTimeout(s, asterisk, log);
      }
      return;
    }
    if (event.type !== "INBOUND_CALL_STARTED") return;
    try {
      await handleInboundCall(event, asterisk, log);
    } catch (err) {
      log.error({ err, providerCallId: event.providerCallId }, "inbound_call_router.failed");
      endIvr(event.providerCallId);
      await asterisk.noRouteFallback(event.providerCallId).catch(() => {});
    }
  });

  // Fila: entrega as chamadas em espera e os callbacks a quem ficar livre.
  let ticking = false;
  setInterval(() => {
    if (ticking) return;
    ticking = true;
    queueTick(asterisk, log)
      .then(() => dispatchCallbacks(fastify, occupiedExtensionIds(), (t) => [...queue.values()].some((q) => q.tenantId === t)))
      .catch((err) => log.error({ err }, "inbound_call_router.queue_tick_failed"))
      .finally(() => (ticking = false));
  }, QUEUE_TICK_MS).unref();
}

async function handleInboundCall(
  event: InboundEvent,
  asterisk: AsteriskAdapter,
  log: FastifyBaseLogger
): Promise<void> {
  // Quando a chamada entrou por um trunk exclusivo de um cliente (peering por
  // IP), o tenant vem no evento e a rota procura-se só dentro dele. É mais
  // correcto do que procurar pelo DID em toda a plataforma: num peering a
  // numeração é interna do cliente e repete-se entre clientes — sem isto, a
  // chamada de um cliente podia tocar na extensão de outro.
  const route = event.tenantId
    ? await resolveInboundForTenant(event.tenantId, event.did)
    : await resolveInboundGlobal(event.did);

  if (!route) {
    log.info({ did: event.did, tenantId: event.tenantId ?? null }, "inbound_call_router.no_route");
    await asterisk.noRouteFallback(event.providerCallId);
    return;
  }
  lineOf.set(event, [route.name, event.did].filter(Boolean).join(" · "));
  await routeTo(event, route.tenantId, route, asterisk, log);
}

/** Encaminha para um destino — usado pela rota de entrada e pelas opções do IVR. */
async function routeTo(
  event: InboundEvent,
  tenantId: string,
  dest: Dest,
  asterisk: AsteriskAdapter,
  log: FastifyBaseLogger
): Promise<void> {
  if (dest.destType === "IVR") {
    await startIvr(event, tenantId, dest.destValue, asterisk, log);
    return;
  }

  // FIFO: havendo já gente na fila para este destino, entra atrás deles.
  const waiting = [...queue.values()].some(
    (q) => q.tenantId === tenantId && q.dest.destType === dest.destType && q.dest.destValue === dest.destValue
  );
  const targets = waiting ? [] : await resolveTargets(tenantId, dest);
  const cfg = await tenantQueueConfig(tenantId);
  if (targets.length === 0 && cfg.maxWaitSecs === 0) {
    log.warn({ did: event.did, dest }, "inbound_call_router.no_target");
    await asterisk.noRouteFallback(event.providerCallId);
    return;
  }

  // O registo nasce aqui, assim que se sabe de quem é a chamada: a tabela Call é
  // a fonte de verdade da facturação (ver routes/v1/usage.ts) e sem linha a
  // chamada é invisível — não aparece na lista nem conta para o consumo. Fica de
  // fora, de propósito, tudo o que caiu no noRouteFallback acima: uma chamada
  // que não tocou em ninguém não se regista nem se cobra.
  const callId = await openInboundCall(event, tenantId, log);
  const groupId = dest.destType === "GROUP" ? dest.destValue : null;
  if (callId) await markInboundQueued(callId, groupId, log);
  const hold = await startHold(event, tenantId, asterisk, log);
  const ctx: RingCtx = { event, tenantId, dest, groupId, callId, hold, since: new Date(), cfg };
  if (targets.length === 0) enqueue(ctx, log);
  else await ringTargets(ctx, targets, asterisk, log);
}

interface RingTarget extends LegTarget {
  sipAuthUser: string;
  /** A extensão atende sozinha (definido pelo administrador). */
  autoAnswer: boolean;
}

/** Extensões a tocar: a extensão, ou os membros activos do grupo. */
async function resolveTargets(tenantId: string, dest: Dest): Promise<RingTarget[]> {
  const select = { id: true, number: true, sipAuthUser: true, autoAnswer: true } as const;
  let exts: { id: string; number: string; sipAuthUser: string; autoAnswer: boolean }[] = [];
  if (dest.destType === "EXTENSION") {
    const ext = await prisma.extension.findFirst({
      // Em pausa (melhoria 4) não recebe chamadas.
      where: { tenantId, number: dest.destValue, isActive: true, pausedAt: null },
      select,
    });
    exts = ext ? [ext] : [];
  } else if (dest.destType === "GROUP") {
    const members = await prisma.extensionGroupMember.findMany({
      where: { groupId: dest.destValue, group: { tenantId }, extension: { isActive: true, pausedAt: null } },
      select: { extension: { select } },
    });
    exts = members.map((m) => m.extension);
  }
  // Tipificação obrigatória: quem ainda está a tipificar a chamada anterior
  // não recebe outra (ver callTyping.service.ts). Nem quem está em chamada, a
  // tocar ou a tratar um callback — é isso que faz a chamada esperar na fila.
  const [busy, onCallback] = await Promise.all([busyExtensionIds(exts.map((e) => e.id)), callbackBusyExtensionIds(tenantId)]);
  const occupied = occupiedExtensionIds();
  return exts
    .filter((e) => !busy.has(e.id) && !occupied.has(e.id) && !onCallback.has(e.id))
    .map((e) => ({ extensionId: e.id, number: e.number, sipAuthUser: e.sipAuthUser, autoAnswer: e.autoAnswer }));
}

/** Estado da perna de uma extensão enquanto os seus canais tocam. */
interface ExtLeg {
  extensionId: string;
  legId: string | undefined;
  pending: Set<string>; // canais ainda a tocar
  outcomes: CallLegOutcome[];
  done: boolean;
}

async function ringTargets(ctx: RingCtx, targets: RingTarget[], asterisk: AsteriskAdapter, log: FastifyBaseLogger): Promise<void> {
  const { event, groupId, callId, tenantId, hold } = ctx;
  const bridge = { id: hold.bridgeId };
  // Sinal para o agente: a chamada vem da fila e já esperou X segundos.
  const waitedSecs = Math.round((Date.now() - ctx.since.getTime()) / 1000);

  // Uma perna por extensão, aberta ANTES de tocar: o id segue no INVITE
  // (X-Falai-Leg-Id) para o webphone poder gravar o motivo de uma recusa.
  const legIds = callId ? await openLegs({ tenantId, callId, groupId, targets }, log) : new Map<string, string>();

  const extLegs = new Map<string, ExtLeg>(); // extensionId → estado
  const extByChannel = new Map<string, ExtLeg>();
  const originated = await Promise.all(
    targets.flatMap((t) => {
      const legId = legIds.get(t.extensionId);
      const line = lineOf.get(event);
      const ext: ExtLeg = { extensionId: t.extensionId, legId, pending: new Set(), outcomes: [], done: false };
      extLegs.set(t.extensionId, ext);
      const variables: Record<string, string> = {
        ...(legId && { "PJSIP_HEADER(add,X-Falai-Leg-Id)": legId }),
        ...(waitedSecs >= 5 && { "PJSIP_HEADER(add,X-Falai-Queue-Wait)": String(waitedSecs) }),
        // Codificado: o nome da linha pode ter acentos e o header SIP é ASCII.
        ...(line && { "PJSIP_HEADER(add,X-Falai-Line)": encodeURIComponent(line) }),
        // Atendimento automático: o webphone lê o X-Falai-Auto-Answer; os
        // telefones físicos (Yealink, Grandstream...) o Call-Info answer-after=0.
        ...(t.autoAnswer && {
          "PJSIP_HEADER(add,X-Falai-Auto-Answer)": "1",
          "PJSIP_HEADER(add,Call-Info)": "<sip:falai>;answer-after=0",
        }),
      };
      return [extensionEndpointId(t.sipAuthUser), extensionWebEndpointId(t.sipAuthUser)].map((endpointId) =>
        asterisk
          .originateToPjsipEndpoint(endpointId, `ring:${bridge.id}`, event.callerIdNum, RING_TIMEOUT_SECS, variables)
          .then((ch) => {
            ext.pending.add(ch.id);
            extByChannel.set(ch.id, ext);
            return ch.id;
          })
          .catch((err) => {
            log.warn({ err, endpointId }, "inbound_call_router.originate_failed");
            return null;
          })
      );
    })
  );
  const channelIds = originated.filter((id): id is string => id !== null);
  // Extensão sem nenhum canal a tocar (hardphone e webphone offline).
  for (const ext of extLegs.values()) {
    if (ext.pending.size === 0 && ext.legId) {
      ext.done = true;
      void endLeg(ext.legId, "FAILED", null, log);
    }
  }

  // A partir daqui a chamada tocou mesmo em alguém — é o que distingue "não
  // atenderam" de "desligou no menu".
  if (channelIds.length > 0) rangExtension.add(event.providerCallId);

  // A música pára ANTES de o agente entrar na bridge, senão ouvia-a também.
  const stopRingback = () => hold.stop();
  const ringingExt = new Set([...extLegs.values()].filter((e) => !e.done).map((e) => e.extensionId));
  const legs: InboundLegs = { bridgeId: bridge.id, ringing: channelIds, stopHold: stopRingback, tenantId, callId, groupId, ringingExt };
  legsByCaller.set(event.providerCallId, legs);

  if (channelIds.length === 0) {
    log.warn({ did: event.did, targets }, "inbound_call_router.no_target_reachable");
    legsByCaller.delete(event.providerCallId);
    await requeueOrGiveUp(ctx, asterisk, log);
    return;
  }

  asterisk.registerRingGroup(
    channelIds,
    (answeredId) => {
      // Quem ligou pode ter desligado entre o toque e o atendimento.
      if (legsByCaller.get(event.providerCallId) !== legs) {
        asterisk.hangup(answeredId).catch(() => {});
        return;
      }
      legs.ringing = [];
      legs.ringingExt.clear();
      legs.answered = answeredId;
      // Relatórios: esta extensão atendeu; as outras deixam de tocar.
      const winner = extByChannel.get(answeredId);
      if (winner) {
        legs.answeredExtensionId = winner.extensionId;
        legs.answeredAt = new Date();
      }
      for (const ext of extLegs.values()) {
        if (ext.done || !ext.legId) continue;
        ext.done = true;
        void (ext === winner ? answerLeg(ext.legId, log) : endLeg(ext.legId, "CANCELLED", null, log));
      }
      callerByAgent.set(answeredId, event.providerCallId);
      // Instante em que ALGUÉM atendeu — é a partir daqui que há conversa e,
      // portanto, tempo a cobrar.
      void markInboundAnswered(event.providerCallId, log);
      stopRingback()
        .then(() => asterisk.addChannelToBridge(bridge.id, answeredId))
        .then(() => {
          // Só depois de os dois lados estarem na bridge é que há conversa para
          // gravar — gravar antes disso dava um ficheiro com o sinal de chamada.
          if (callId) {
            void startCallRecording({ callId, tenantId, bridgeId: bridge.id, asterisk, log });
          }
          void playMonitoringNotice(tenantId, bridge.id, asterisk, log);
        })
        .catch((err) => log.error({ err }, "inbound_call_router.bridge_join_failed"));
      for (const id of channelIds) {
        if (id !== answeredId) asterisk.hangup(id).catch(() => {});
      }
    },
    () => {
      // Toques cancelados por quem ligou ter desligado: já está tudo limpo.
      if (legsByCaller.get(event.providerCallId) !== legs) return;
      legsByCaller.delete(event.providerCallId);
      log.info({ did: event.did }, "inbound_call_router.nobody_answered");
      void requeueOrGiveUp(ctx, asterisk, log);
    },
    (channelId, cause) => {
      const ext = extByChannel.get(channelId);
      if (!ext || ext.done) return;
      ext.pending.delete(channelId);
      const outcome = classifyLegCause(cause, legsByCaller.get(event.providerCallId) !== legs);
      // Recusar num aparelho é uma decisão do agente: o outro aparelho da
      // mesma extensão deixa de tocar.
      if (outcome === "REJECTED") {
        for (const id of ext.pending) asterisk.hangup(id).catch(() => {});
        ext.pending.clear();
      }
      ext.outcomes.push(outcome);
      if (ext.pending.size > 0) return;
      ext.done = true;
      legs.ringingExt.delete(ext.extensionId);
      if (ext.legId) void endLeg(ext.legId, mergeOutcomes(ext.outcomes), cause, log);
    }
  );
}

// ─── Fila de espera + callback ──────────────────────────────────────────────
// Ver services/callQueue.service.ts. Quem liga fica numa bridge só sua, com a
// música de espera (ou o sinal de chamada); a cada QUEUE_TICK_MS procura-se
// uma extensão livre do destino e, havendo, toca nela. Por ordem de chegada.
// ponytail: estado em memória — um reinício da API larga quem está na fila;
// passar para Redis se houver mais de uma instância da API.

const QUEUE_TICK_MS = 2_000;

/** Espera de quem liga: a bridge e o som que lá toca. stop/start para a oferta de callback. */
interface Hold {
  bridgeId: string;
  start: () => Promise<void>;
  stop: () => Promise<unknown>;
}

/** Tudo o que é preciso para (voltar a) tocar a chamada nas extensões do destino. */
interface RingCtx {
  event: InboundEvent;
  tenantId: string;
  dest: Dest;
  groupId: string | null;
  callId: string | null;
  hold: Hold;
  since: Date;
  cfg: QueueConfig;
}

interface QueueEntry extends RingCtx {
  offered: boolean;
  /** Id do playback da oferta enquanto toca (a música está parada). */
  offering?: string | undefined;
}
const queue = new Map<string, QueueEntry>(); // canal do trunk → entrada (ordem = chegada)
/** Quem pediu callback e está a ouvir o agradecimento: canal → playback. */
const callbackThanks = new Map<string, string>();
const callbackBridges = new Map<string, string>();

/** Quem está à espera na fila agora (só leitura) — para a supervisão e a TV da sala. */
export function queuedCalls(tenantId: string): { callId: string | null; groupId: string | null; since: Date }[] {
  return [...queue.values()]
    .filter((q) => q.tenantId === tenantId)
    .map((q) => ({ callId: q.callId, groupId: q.groupId, since: q.since }));
}

/** Extensões em chamada de entrada ou a tocar agora. */
function occupiedExtensionIds(): Set<string> {
  const out = new Set<string>();
  for (const l of legsByCaller.values()) {
    if (l.answeredExtensionId) out.add(l.answeredExtensionId);
    for (const id of l.ringingExt) out.add(id);
  }
  return out;
}

/**
 * Atende, põe quem liga numa bridge e começa a música de espera do cliente
 * (ou, sem música, o sinal de chamada). Sem nada ouvia silêncio e desligava.
 */
async function startHold(event: InboundEvent, tenantId: string, asterisk: AsteriskAdapter, log: FastifyBaseLogger): Promise<Hold> {
  const bridge = await asterisk.createBridge();
  await asterisk.answerChannel(event.providerCallId);
  await asterisk.addChannelToBridge(bridge.id, event.providerCallId);
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { holdAudio: true } });
  let moh = false;
  let ringbackId: string | null = null;
  const hold: Hold = {
    bridgeId: bridge.id,
    async start() {
      if (t?.holdAudio) {
        try {
          await asterisk.startBridgeMoh(bridge.id, holdMusicClass(tenantId));
          moh = true;
          return;
        } catch (err) {
          log.warn({ err, providerCallId: event.providerCallId }, "inbound_call_router.hold_music_failed");
        }
      }
      try {
        ringbackId = (await asterisk.startRingback(event.providerCallId)).id;
      } catch (err) {
        log.warn({ err, providerCallId: event.providerCallId }, "inbound_call_router.ringback_failed");
      }
    },
    stop() {
      const p = moh
        ? asterisk.stopBridgeMoh(bridge.id).catch(() => {})
        : ringbackId
          ? asterisk.stopPlayback(ringbackId).catch(() => {})
          : Promise.resolve();
      moh = false;
      ringbackId = null;
      return p;
    },
  };
  await hold.start();
  return hold;
}

function enqueue(ctx: RingCtx, log: FastifyBaseLogger): void {
  // Esperar na fila e desligar conta como "não atendida" (SMS de chamada perdida).
  rangExtension.add(ctx.event.providerCallId);
  queue.set(ctx.event.providerCallId, { ...ctx, offered: false });
  log.info({ did: ctx.event.did, dest: ctx.dest }, "inbound_call_router.queued");
}

/** Ninguém atendeu / ninguém alcançável: volta à fila enquanto houver tempo. */
async function requeueOrGiveUp(ctx: RingCtx, asterisk: AsteriskAdapter, log: FastifyBaseLogger): Promise<void> {
  const left = ctx.cfg.maxWaitSecs * 1000 - (Date.now() - ctx.since.getTime());
  if (left > 0) {
    const prev = queue.get(ctx.event.providerCallId);
    queue.set(ctx.event.providerCallId, { ...ctx, offered: prev?.offered ?? false });
    rangExtension.add(ctx.event.providerCallId);
    return;
  }
  await giveUp(ctx, asterisk);
}

async function giveUp(ctx: RingCtx, asterisk: AsteriskAdapter): Promise<void> {
  queue.delete(ctx.event.providerCallId);
  await ctx.hold.stop();
  await asterisk.noRouteFallback(ctx.event.providerCallId).catch(() => {});
  await asterisk.destroyBridge(ctx.hold.bridgeId).catch(() => {});
}

/** Quem ligou desligou: larga a fila (ou o agradecimento do callback). */
async function leaveQueue(callerId: string, asterisk: AsteriskAdapter): Promise<void> {
  const q = queue.get(callerId);
  const bridgeId = q?.hold.bridgeId ?? callbackBridges.get(callerId);
  queue.delete(callerId);
  callbackThanks.delete(callerId);
  callbackBridges.delete(callerId);
  if (q) await q.hold.stop();
  if (bridgeId) await asterisk.destroyBridge(bridgeId).catch(() => {});
}

/** Só para testes: o estado em memória não pode passar de um teste para o outro. */
export function resetInboundRouterState(): void {
  legsByCaller.clear();
  callerByAgent.clear();
  queue.clear();
  callbackThanks.clear();
  callbackBridges.clear();
}

async function queueTick(asterisk: AsteriskAdapter, log: FastifyBaseLogger): Promise<void> {
  // Sobre uma cópia: quem não se alcança volta à fila pelo requeueOrGiveUp e,
  // a iterar o Map vivo, era apanhado outra vez no mesmo ciclo — um originate
  // a falhar dava centenas de tentativas por segundo (incidente 2026-10-15).
  for (const [id, q] of [...queue]) {
    // Pode ter saído (desligou) ou ter sido trocada enquanto se esperava acima.
    if (queue.get(id) !== q) continue;
    const waited = Date.now() - q.since.getTime();
    if (waited >= q.cfg.maxWaitSecs * 1000) {
      log.info({ did: q.event.did, waitedSecs: Math.round(waited / 1000) }, "inbound_call_router.queue_timeout");
      await giveUp(q, asterisk);
      continue;
    }
    // resolveTargets já tira quem está a tocar — inclui o que este ciclo acabou de entregar.
    const targets = await resolveTargets(q.tenantId, q.dest);
    if (targets.length > 0) {
      queue.delete(id);
      if (q.offering) {
        await asterisk.stopPlayback(q.offering).catch(() => {});
        await q.hold.start();
      }
      await ringTargets(q, targets, asterisk, log);
      continue;
    }
    if (q.cfg.callback && !q.offered && q.event.callerIdNum && waited >= q.cfg.callbackAfterSecs * 1000) {
      q.offered = true;
      try {
        await q.hold.stop();
        q.offering = (await asterisk.playMediaOnChannel(id, queueOfferPrompt(q.tenantId))).id;
      } catch (err) {
        log.warn({ err, providerCallId: id }, "inbound_call_router.callback_offer_failed");
        q.offering = undefined;
        await q.hold.start();
      }
    }
  }
}

/** Carregou 1 depois da oferta: é o consentimento para lhe ligarmos de volta. */
async function onQueueDigit(q: QueueEntry, digit: string, asterisk: AsteriskAdapter, log: FastifyBaseLogger): Promise<void> {
  if (digit !== "1" || !q.offered || !q.cfg.callback || !q.event.callerIdNum) return;
  const id = q.event.providerCallId;
  queue.delete(id);
  rangExtension.delete(id); // pediu que lhe liguem: não é chamada perdida
  try {
    await requestCallback({ tenantId: q.tenantId, callId: q.callId, groupId: q.groupId, number: q.event.callerIdNum });
    log.info({ providerCallId: id }, "inbound_call_router.callback_requested");
    if (q.offering) await asterisk.stopPlayback(q.offering).catch(() => {});
    await q.hold.stop();
    callbackBridges.set(id, q.hold.bridgeId);
    const pb = await asterisk.playMediaOnChannel(id, queueThanksPrompt(q.tenantId));
    callbackThanks.set(id, pb.id);
    // Se o PROMPT_FINISHED não chegar, desliga na mesma.
    setTimeout(() => void endAfterCallback(id, asterisk), 15_000).unref();
  } catch (err) {
    log.error({ err, providerCallId: id }, "inbound_call_router.callback_failed");
    await endAfterCallback(id, asterisk);
  }
}

async function endAfterCallback(callerId: string, asterisk: AsteriskAdapter): Promise<void> {
  const bridgeId = callbackBridges.get(callerId);
  callbackThanks.delete(callerId);
  callbackBridges.delete(callerId);
  await asterisk.hangup(callerId).catch(() => {});
  if (bridgeId) await asterisk.destroyBridge(bridgeId).catch(() => {});
}

// ─── IVR ────────────────────────────────────────────────────────────────────
// Toca as boas-vindas, se o menu as tiver (custom/ivr_<id>_welcome, só uma vez),
// depois a saudação do menu (custom/ivr_<id>, gerada por TTS ao gravar) e espera
// por um dígito. O chamador pode premir a meio da saudação. Dígito inválido ou
// silêncio repetem a saudação até maxRetries; depois cai no aviso de "sem
// serviço". O tempo no menu não se cobra: a cobrança conta de quando uma
// extensão atende (ver closeInboundCall).
// ponytail: sessões em memória — um reinício da API larga os menus a meio;
// passar para Redis se houver mais de uma instância da API.

export interface IvrOption extends Dest { digit: string }

interface IvrSession {
  event: InboundEvent;
  tenantId: string;
  menu: { id: string; options: IvrOption[]; timeoutSecs: number; maxRetries: number };
  retries: number;
  playbackId?: string;
  /** A tocar as boas-vindas: o fim do playback passa à saudação, não arma a espera. */
  welcome?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const ivrSessions = new Map<string, IvrSession>();

async function startIvr(
  event: InboundEvent,
  tenantId: string,
  menuId: string,
  asterisk: AsteriskAdapter,
  log: FastifyBaseLogger
): Promise<void> {
  const menu = await prisma.ivrMenu.findFirst({
    where: { id: menuId, tenantId },
    select: { id: true, options: true, timeoutSecs: true, maxRetries: true, welcomeAudio: true },
  });
  if (!menu) {
    log.warn({ did: event.did, menuId }, "inbound_call_router.ivr_not_found");
    await asterisk.noRouteFallback(event.providerCallId);
    return;
  }
  await openInboundCall(event, tenantId, log);
  await asterisk.answerChannel(event.providerCallId);

  endIvr(event.providerCallId); // submenu: substitui a sessão do menu anterior
  const { welcomeAudio, ...menuData } = menu;
  const s: IvrSession = {
    event,
    tenantId,
    menu: { ...menuData, options: Array.isArray(menu.options) ? (menu.options as unknown as IvrOption[]) : [] },
    retries: 0,
  };
  ivrSessions.set(event.providerCallId, s);
  if (welcomeAudio) await playWelcome(s, asterisk, log);
  else await playGreeting(s, asterisk, log);
}

// Boas-vindas: tocam uma vez; um dígito a meio já conta (onIvrDigit). Se
// falharem, segue-se para a saudação em vez de largar a chamada.
async function playWelcome(s: IvrSession, asterisk: AsteriskAdapter, log: FastifyBaseLogger): Promise<void> {
  const id = s.event.providerCallId;
  try {
    s.welcome = true;
    s.playbackId = (await asterisk.playMediaOnChannel(id, `ivr_${s.menu.id}_welcome`)).id;
  } catch (err) {
    log.warn({ err, providerCallId: id }, "inbound_call_router.ivr_welcome_failed");
    await playGreeting(s, asterisk, log);
  }
}

async function playGreeting(s: IvrSession, asterisk: AsteriskAdapter, log: FastifyBaseLogger): Promise<void> {
  const id = s.event.providerCallId;
  s.welcome = false;
  try {
    s.playbackId = (await asterisk.playMediaOnChannel(id, `ivr_${s.menu.id}`)).id;
  } catch (err) {
    log.error({ err, providerCallId: id }, "inbound_call_router.ivr_play_failed");
    endIvr(id);
    await asterisk.noRouteFallback(id).catch(() => {});
  }
}

function armIvrTimeout(s: IvrSession, asterisk: AsteriskAdapter, log: FastifyBaseLogger): void {
  clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    if (ivrSessions.get(s.event.providerCallId) === s) void retryIvr(s, asterisk, log);
  }, s.menu.timeoutSecs * 1000);
}

async function retryIvr(s: IvrSession, asterisk: AsteriskAdapter, log: FastifyBaseLogger): Promise<void> {
  const id = s.event.providerCallId;
  if (++s.retries > s.menu.maxRetries) {
    log.info({ providerCallId: id, menuId: s.menu.id }, "inbound_call_router.ivr_gave_up");
    endIvr(id);
    await asterisk.noRouteFallback(id).catch(() => {});
    return;
  }
  if (s.playbackId) await asterisk.stopPlayback(s.playbackId).catch(() => {});
  await playGreeting(s, asterisk, log);
}

async function onIvrDigit(s: IvrSession, digit: string, asterisk: AsteriskAdapter, log: FastifyBaseLogger): Promise<void> {
  clearTimeout(s.timer);
  const opt = s.menu.options.find((o) => o.digit === digit);
  log.info({ providerCallId: s.event.providerCallId, digit, dest: opt ?? null }, "inbound_call_router.ivr_digit");
  if (!opt) {
    await retryIvr(s, asterisk, log);
    return;
  }
  endIvr(s.event.providerCallId);
  if (s.playbackId) await asterisk.stopPlayback(s.playbackId).catch(() => {});
  await routeTo(s.event, s.tenantId, opt, asterisk, log);
}

function endIvr(providerCallId: string): void {
  const s = ivrSessions.get(providerCallId);
  if (!s) return;
  clearTimeout(s.timer);
  ivrSessions.delete(providerCallId);
}

// ─── Inquérito de satisfação por voz (fase 8) ───────────────────────────────
// Ver services/csat.service.ts. O agente desligou: quem ligou ouve a pergunta
// (csat_<tenant>, gerada por TTS ao gravar as definições) e carrega 1–5.
// ponytail: sessões em memória, como o IVR — passar para Redis com várias APIs.

const CSAT_WAIT_MS = 8_000;

interface CsatSession {
  callerId: string;
  tenantId: string;
  callId: string | null;
  agentId: string | null;
  groupId: string | null;
  playbackId?: string;
  thanking?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
const csatSessions = new Map<string, CsatSession>();
/** Quando o agente desligou: daí para a frente é inquérito, não conversa (não se cobra). */
const csatCutoff = new Map<string, Date>();

async function startCsat(callerId: string, asterisk: AsteriskAdapter, log: FastifyBaseLogger): Promise<boolean> {
  const legs = legsByCaller.get(callerId);
  if (!legs?.answeredAt || !legs.callId) return false;
  try {
    if (!(await tenantCsatConfig(legs.tenantId)).voice) return false;
    csatCutoff.set(callerId, new Date());
    // A gravação é da conversa — o inquérito fica de fora.
    await stopCallRecording(legs.callId, asterisk, log);
    const s: CsatSession = {
      callerId,
      tenantId: legs.tenantId,
      callId: legs.callId,
      agentId: await agentUserOfExtension(legs.tenantId, legs.answeredExtensionId),
      groupId: legs.groupId,
    };
    csatSessions.set(callerId, s);
    s.playbackId = (await asterisk.playMediaOnChannel(callerId, csatPrompt(legs.tenantId))).id;
    return true;
  } catch (err) {
    log.warn({ err, callerId }, "inbound_call_router.csat_start_failed");
    endCsat(callerId);
    return false; // sem áudio ou sem config: desliga-se como antes
  }
}

function armCsatTimeout(s: CsatSession, asterisk: AsteriskAdapter): void {
  clearTimeout(s.timer);
  s.timer = setTimeout(() => void hangupCsat(s, asterisk), CSAT_WAIT_MS);
}

async function onCsatDigit(s: CsatSession, digit: string, asterisk: AsteriskAdapter, log: FastifyBaseLogger): Promise<void> {
  if (s.thanking || !/^[1-5]$/.test(digit)) return;
  clearTimeout(s.timer);
  s.thanking = true;
  try {
    await recordVoiceCsat({ tenantId: s.tenantId, callId: s.callId, agentId: s.agentId, groupId: s.groupId, score: Number(digit) });
    if (s.playbackId) await asterisk.stopPlayback(s.playbackId).catch(() => {});
    s.playbackId = (await asterisk.playMediaOnChannel(s.callerId, csatThanksPrompt(s.tenantId))).id;
    armCsatTimeout(s, asterisk); // se o PROMPT_FINISHED não chegar, desliga na mesma
  } catch (err) {
    log.warn({ err, callerId: s.callerId }, "inbound_call_router.csat_answer_failed");
    await hangupCsat(s, asterisk);
  }
}

async function hangupCsat(s: CsatSession, asterisk: AsteriskAdapter): Promise<void> {
  endCsat(s.callerId);
  await asterisk.hangup(s.callerId).catch(() => {});
}

function endCsat(callerId: string): void {
  const s = csatSessions.get(callerId);
  if (!s) return;
  clearTimeout(s.timer);
  csatSessions.delete(callerId);
}

/**
 * Abre o registo da chamada de entrada. Idempotente pelo id do canal do trunk:
 * a coluna `yeastarCallId` é única, por isso uma reentrega do StasisStart (ou
 * dois handlers a correr em paralelo) não duplica a linha nem a rebobina para
 * RINGING — é a mesma garantia que o CDR do webphone usa.
 */
async function openInboundCall(
  event: InboundEvent,
  tenantId: string,
  log: FastifyBaseLogger
): Promise<string | null> {
  try {
    // Cliente pelo número de origem (melhoria 3): a tipificação e as notas da
    // chamada ficam ligadas a ele. Uma falha aqui não pode travar a chamada.
    const contactId = await findContactIdForCaller(tenantId, event.callerIdNum).catch(() => null);
    const call = await prisma.call.upsert({
      where: { yeastarCallId: event.providerCallId },
      create: {
        tenantId,
        kind: "INBOUND",
        status: "RINGING",
        // O DID é o número que o chamador marcou: do nosso lado é o destino.
        toNumber: event.did,
        ...(event.callerIdNum ? { fromNumber: event.callerIdNum } : {}),
        ...(contactId && { contactId }),
        yeastarCallId: event.providerCallId,
        startedAt: new Date(),
      },
      update: {},
      select: { id: true },
    });
    return call.id;
  } catch (err) {
    // Contabilidade nunca derruba a chamada: sem registo o cliente perde a
    // linha na lista, mas continua a falar.
    log.error({ err, providerCallId: event.providerCallId }, "inbound_call_router.call_row_failed");
    return null;
  }
}

/**
 * A chamada começou a tocar em extensões (fim do IVR). Só o primeiro conta: um
 * submenu que volta a encaminhar não reinicia a espera.
 */
async function markInboundQueued(callId: string, groupId: string | null, log: FastifyBaseLogger): Promise<void> {
  try {
    await prisma.call.updateMany({
      where: { id: callId, queuedAt: null },
      data: { queuedAt: new Date(), groupId },
    });
  } catch (err) {
    log.error({ err, callId }, "inbound_call_router.queue_mark_failed");
  }
}

/**
 * Aviso ao cliente de que a chamada pode ser monitorizada (Lei 22/11), quando
 * o tenant o liga. Toca na bridge assim que a conversa começa, para os dois
 * ouvirem — o mesmo sítio do aviso de gravação.
 */
async function playMonitoringNotice(
  tenantId: string,
  bridgeId: string,
  asterisk: AsteriskAdapter,
  log: FastifyBaseLogger
): Promise<void> {
  try {
    const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { monitoringNotice: true } });
    if (t?.monitoringNotice) await asterisk.playMediaOnBridge(bridgeId, monitoringNoticePrompt(tenantId));
  } catch (err) {
    log.warn({ err, tenantId }, "inbound_call_router.monitoring_notice_failed");
  }
}

/** Nome do áudio do aviso de monitorização do tenant (carregado no CRM). */
export const monitoringNoticePrompt = (tenantId: string) => `monitor_${tenantId}`;

/** Passa o registo a IN_PROGRESS quando uma das pernas do ring group atende. */
async function markInboundAnswered(providerCallId: string, log: FastifyBaseLogger): Promise<void> {
  try {
    await prisma.call.updateMany({
      where: { yeastarCallId: providerCallId, kind: "INBOUND", status: "RINGING" },
      data: { status: "IN_PROGRESS", answeredAt: new Date() },
    });
  } catch (err) {
    log.error({ err, providerCallId }, "inbound_call_router.answer_mark_failed");
  }
}

/**
 * Fecha o registo e cobra, de uma vez só — como no CDR do webphone, não há
 * reserva a acertar porque a chamada só é conhecida depois de acontecer.
 *
 * IDEMPOTÊNCIA: o updateMany só apanha a linha enquanto ela está RINGING ou
 * IN_PROGRESS. Quem fizer a transição apanha `count === 1` e é o único a cobrar;
 * um segundo evento terminal para o mesmo canal encontra a linha já fechada,
 * apanha `count === 0` e sai sem tocar na carteira.
 */
async function closeInboundCall(
  providerCallId: string,
  endedAt: Date,
  asterisk: AsteriskAdapter,
  fastify: FastifyInstance,
  log: FastifyBaseLogger
): Promise<void> {
  // Lê-se e larga-se sempre, mesmo quando não há nada a fazer com isto: deixar
  // a entrada para trás era ir enchendo o Set a cada chamada.
  const rang = rangExtension.delete(providerCallId);
  try {
    const call = await prisma.call.findUnique({
      where: { yeastarCallId: providerCallId },
      select: { id: true, tenantId: true, kind: true, answeredAt: true, fromNumber: true },
    });
    // Os eventos terminais chegam para TODAS as chamadas do motor (directas,
    // agente de IA, ...) — aqui só nos interessam as de entrada.
    if (!call || call.kind !== "INBOUND") return;

    // Acabou a conversa, acabou a gravação. É este fecho que dispara o
    // RecordingFinished, e portanto o registo do ficheiro na chamada.
    await stopCallRecording(call.id, asterisk, log);

    // Não se usa o `durationSecs` do evento: o canal do trunk é atendido por nós
    // no início do encaminhamento, por isso a duração dele inclui o tempo de
    // toque. Cobrar isso era cobrar chamadas que ninguém atendeu. O tempo
    // facturável conta-se do momento em que uma extensão atendeu.
    // Math.ceil e não Math.round: o `answeredAt` só existe se alguém atendeu
    // mesmo, por isso uma chamada de 400 ms é uma chamada atendida. Com round
    // dava 0 segundos, e 0 segundos não se cobra em modo nenhum — nem sequer
    // em PER_CALL, onde a chamada devia custar o preço cheio.
    const billedSecs = call.answeredAt
      ? Math.max(0, Math.ceil((endedAt.getTime() - call.answeredAt.getTime()) / 1000))
      : 0;
    const status = call.answeredAt ? "COMPLETED" : "NO_ANSWER";

    const claimed = await prisma.call.updateMany({
      where: { id: call.id, status: { in: ["RINGING", "IN_PROGRESS"] } },
      data: { status, outcome: status, endedAt, durationSecs: billedSecs, billedSecs },
    });
    if (claimed.count === 0) return; // já fechada (e já cobrada) por outro evento
    await closeLegs(call.id, call.tenantId, endedAt, log);

    if (billedSecs <= 0) {
      // Ninguém atendeu: não há nada a cobrar, mas há a quem responder. Só se
      // avisa quem chegou a fazer tocar uma extensão — ver rangExtension.
      if (status === "NO_ANSWER" && rang) {
        await notifyMissedCall({
          fastify,
          tenantId: call.tenantId,
          toNumber: call.fromNumber,
          callId: call.id,
          log,
        });
      }
      return;
    }
    // Chamada interna (uma extensão da central do cliente a ligar para o seu
    // DID): fica registada, mas não se cobra nem se manda inquérito por SMS.
    if (isInternalNumber(call.fromNumber)) {
      log.info({ callId: call.id, tenantId: call.tenantId, from: call.fromNumber, billedSecs }, "inbound_call_router.internal_not_charged");
      return;
    }
    await chargeInboundCall(call.id, call.tenantId, billedSecs, log);
    // Inquérito por SMS (fase 8), se o cliente o ligou e não respondeu já por voz.
    void (async () => {
      const full = await prisma.call.findUnique({ where: { id: call.id }, select: { contactId: true, groupId: true, ticketId: true } });
      const agentId = await agentOf(call.tenantId, { callId: call.id }).catch(() => null);
      await sendSmsCsat(fastify, { id: call.id, tenantId: call.tenantId, fromNumber: call.fromNumber, contactId: full?.contactId ?? null, groupId: full?.groupId ?? null, ticketId: full?.ticketId ?? null }, agentId, log);
      // Helpdesk externo com "ticket em todas as chamadas": cria-o já (vai para o Freshdesk pela fila).
      const hd = await activeConnection(call.tenantId);
      if (hd?.ticketOnCall === "ALWAYS" && !full?.ticketId) {
        const crm = await crmUrlForTenant(call.tenantId);
        const agent = agentId ? (await prisma.tenantUser.findUnique({ where: { id: agentId }, select: { name: true } }))?.name : null;
        await createTicket(call.tenantId, null, {
          subject: `Chamada de ${call.fromNumber ?? "número oculto"}`,
          callId: call.id,
          ...(agentId && { assigneeId: agentId }),
          description: [
            `Chamada de entrada atendida${agent ? ` por ${agent}` : ""}, ${billedSecs} s.`,
            hd.includeRecordingLink && crm ? `Chamada e gravação: ${crm}/calls/${call.id}` : null,
          ].filter(Boolean).join("\n"),
        });
      }
    })().catch((err) => log.warn({ err, callId: call.id }, "inbound_call_router.csat_sms_failed"));
  } catch (err) {
    log.error({ err, providerCallId }, "inbound_call_router.close_failed");
  }
}

/**
 * Debita a chamada de entrada. Por decisão de negócio usa-se o MESMO preço do
 * plano que nas chamadas de saída: com PER_CALL dá o preço por chamada, com
 * PER_MINUTE/PER_SECOND o tempo de conversa.
 */
async function chargeInboundCall(
  callId: string,
  tenantId: string,
  billedSecs: number,
  log: FastifyBaseLogger
): Promise<void> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      billingModeOverride: true,
      pricePerMinuteOverrideCents: true,
      plan: { select: { billingMode: true, pricePerMinuteCents: true, pricePerCallCents: true } },
    },
  });
  if (!tenant) return;

  const price: PriceConfig = effectivePrice(tenant);
  const costCents = computeCallCost(billedSecs, price);
  if (costCents <= 0) return;

  // A chamada já aconteceu: se o saldo não chega cobra-se na mesma e o cliente
  // fica negativo — recusar aqui seria dar a chamada de graça.
  const ok = await reserveBalance(tenantId, costCents);
  if (!ok) {
    await prisma.tenant.update({
      where: { id: tenantId },
      data: { balanceCents: { decrement: costCents } },
    });
    log.warn({ tenantId, callId }, "inbound_call_router.charged_into_negative");
  }

  const balance = await prisma.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { balanceCents: true },
  });
  await Promise.all([
    prisma.walletTransaction.create({
      data: {
        tenantId,
        type: "CALL_CHARGE",
        amountCents: -costCents,
        balanceAfterCents: balance.balanceCents,
        note: `Chamada de entrada ${callId} — ${billedSecs}s`,
        reference: callId,
      },
    }),
    prisma.call.update({ where: { id: callId }, data: { costCents } }),
  ]);

  log.info({ callId, tenantId, billedSecs, costCents }, "inbound_call_router.charged");
}
