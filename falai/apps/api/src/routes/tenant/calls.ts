import type { FastifyPluginAsync } from "fastify";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { prisma, type Prisma } from "@falai/db";
import { z } from "zod";
import { recordingContentType, recordingFilePath } from "../../services/callRecording.service.js";
import { transcriptMetrics, type CallTranscript } from "../../services/qaAi.service.js";
import { YeastarAdapter } from "@falai/providers";
import { reserveBalance, computeReservation, effectivePrice } from "../../services/billing.service.js";
import { releaseCallReservation } from "@falai/db";
import { getTenantTelephony, getTenantAsterisk } from "../../services/tenantTelephony.service.js";
import {
  startAsteriskDirectCall,
  hangupAsteriskDirectCall,
  isAsteriskDirectCallActive,
  DirectCallError,
} from "../../services/directCall.service.js";
import { resolveOutboundExtension, NoOutboundLineError } from "../../services/outboundExtension.service.js";
import { ensureCdrSynced, mapPbxCall, PBX_CALL_SELECT, activeInboundCalls } from "../../services/pbxCdr.service.js";
import { callsFilterSchema, callsWhere, pbxCallsWhere } from "../../services/callsFilter.service.js";
import ExcelJS from "exceljs";
import { addTableSheet } from "../../services/excelExport.service.js";
import { callScopeWhere, pbxCallScopeWhere, userScope } from "../../services/userScope.js";
import { SUB_PATH_SELECT, subPathName } from "../../services/callTyping.service.js";

const createSchema = z.object({
  agentId: z.string().min(1),
  to: z.string().min(3),
  variables: z.record(z.string()).optional(),
  // Scheduling is accepted for forward-compat but not yet persisted (no schema column).
  scheduledAt: z.string().optional(),
});

const directCallSchema = z.object({
  fromExtension: z.string().min(1),
  to: z.string().min(3),
});

const hangupSchema = z.object({
  providerCallId: z.string().min(1),
});

// Map a Prisma call row (with agent/contact relations) to the CRM Call shape.
type CallRow = {
  id: string;
  agentId: string | null;
  kind?: string;
  contactId: string | null;
  toNumber: string;
  fromNumber?: string | null;
  status: string;
  outcome: string | null;
  failReason?: string | null;
  durationSecs: number;
  costCents: number;
  startedAt: Date | null;
  endedAt: Date | null;
  createdAt: Date;
  recordingUrl?: string | null;
  variables?: unknown;
  agent?: { name: string } | null;
  contact?: { name: string | null } | null;
  ticket?: { id: string; number: number; subject: string; status: string } | null;
  // Chamadas de entrada: a perna que atendeu (quem atendeu e a tipificação).
  legs?: {
    extensionNumber: string;
    extension: { displayName: string | null } | null;
    category: { name: string } | null;
    subcategory: Parameters<typeof subPathName>[0];
  }[];
  turns?: {
    id: string;
    seq: number;
    role: "AGENT" | "HUMAN" | "SYSTEM";
    text: string;
    sttMs: number | null;
    llmMs: number | null;
    ttsMs: number | null;
    createdAt: Date;
  }[];
};

function mapCall(c: CallRow) {
  const direction = c.kind === "INBOUND" ? "inbound" : "outbound";
  return {
    id: c.id,
    agentId: c.agentId,
    kind: c.kind ?? "AI_AGENT",
    direction,
    contactId: c.contactId,
    to: c.toNumber,
    from: c.fromNumber ?? null,
    // Número do interveniente externo (entrada → origem; saída → destino)
    party: direction === "inbound" ? c.fromNumber ?? c.toNumber : c.toNumber,
    status: c.status,
    outcome: c.outcome,
    failReason: c.failReason ?? null,
    durationSecs: c.durationSecs,
    costCents: c.costCents,
    startedAt: c.startedAt,
    endedAt: c.endedAt,
    createdAt: c.createdAt,
    // Nunca se devolve o caminho do ficheiro: o que o cliente recebe é a rota
    // que o serve, já autenticada e com o dono da chamada validado.
    recordingUrl: c.recordingUrl ? `/tenant/calls/${c.id}/recording` : null,
    agent: c.agent ?? { name: "" },
    contact: c.contact ? { name: c.contact.name ?? "" } : null,
    ...(c.legs && {
      handledBy: c.legs[0]
        ? { number: c.legs[0].extensionNumber, name: c.legs[0].extension?.displayName ?? null }
        : null,
      typing: c.legs[0]?.category
        ? [c.legs[0].category.name, subPathName(c.legs[0].subcategory)].filter(Boolean).join(" › ")
        : null,
    }),
    ...(c.variables !== undefined && { variables: c.variables }),
    ...(c.ticket !== undefined && { ticket: c.ticket }),
    ...(c.turns && {
      turns: c.turns.map((t) => ({
        id: t.id,
        seq: t.seq,
        role: t.role === "AGENT" ? "agent" : "user",
        text: t.text,
        sttMs: t.sttMs,
        llmMs: t.llmMs,
        ttsMs: t.ttsMs,
        createdAt: t.createdAt,
      })),
    }),
  };
}

export const tenantCallsRoutes: FastifyPluginAsync = async (fastify) => {
  const preHandler = [fastify.verifyTenant];

  const listSelect = {
    id: true, agentId: true, kind: true, contactId: true, toNumber: true, fromNumber: true, status: true,
    outcome: true, failReason: true, durationSecs: true, costCents: true,
    startedAt: true, endedAt: true, createdAt: true,
    agent: { select: { name: true } },
    contact: { select: { name: true } },
    legs: {
      where: { outcome: "ANSWERED" as const },
      take: 1,
      select: {
        extensionNumber: true,
        extension: { select: { displayName: true } },
        category: { select: { name: true } },
        subcategory: { select: SUB_PATH_SELECT },
      },
    },
  } satisfies Prisma.CallSelect;

  // GET /tenant/calls — lista paginada, com filtros (ver callsFilter.service.ts)
  fastify.get<{ Querystring: { limit?: string; offset?: string } }>(
    "/",
    { preHandler },
    async (request) => {
      const { tenantId } = request.tenantUser!;
      const { limit = "50", offset = "0" } = request.query;
      const filter = callsFilterSchema.parse(request.query);
      const { status } = filter;
      // Agente: só as suas chamadas; supervisor: as da equipa (services/userScope.ts).
      const scope = await userScope(request.tenantUser!);

      // Tenants CRM (BYO-PBX): a lista vem do CDR do PBX do cliente, não da tabela Call
      const { isCrmPbx } = await ensureCdrSynced(fastify, tenantId);
      if (isCrmPbx) {
        const take = parseInt(limit, 10);
        const skip = parseInt(offset, 10);
        const [rows, total, liveRows] = await Promise.all([
          prisma.pbxCall.findMany({
            where: { AND: [pbxCallsWhere(tenantId, filter), pbxCallScopeWhere(scope)] },
            orderBy: { startedAt: "desc" },
            take,
            skip,
            select: PBX_CALL_SELECT,
          }),
          prisma.pbxCall.count({ where: { AND: [pbxCallsWhere(tenantId, filter), pbxCallScopeWhere(scope)] } }),
          // Chamadas de entrada em curso ainda sem CDR — só na 1ª página e sem filtros
          skip === 0 && scope.kind === "ALL" && !status && !filter.q && !filter.from && !filter.to ? activeInboundCalls(tenantId) : Promise.resolve([]),
        ]);
        const live = liveRows.map(mapCall);
        return { calls: [...live, ...rows.map(mapPbxCall)], total: total + live.length };
      }

      const where = { AND: [callsWhere(tenantId, filter), callScopeWhere(scope)] };
      const [calls, total] = await Promise.all([
        prisma.call.findMany({
          where,
          orderBy: { createdAt: "desc" },
          take: parseInt(limit, 10),
          skip: parseInt(offset, 10),
          select: listSelect,
        }),
        prisma.call.count({ where }),
      ]);

      return { calls: calls.map(mapCall), total };
    },
  );

  // GET /tenant/calls/export.xlsx — a lista filtrada em Excel formatado
  fastify.get("/export.xlsx", { preHandler }, async (request, reply) => {
    const { tenantId } = request.tenantUser!;
    const filter = callsFilterSchema.parse(request.query);
    const MAX = 20_000; // ponytail: limite de linhas por exportação; acima disso, filtrar o período
    const [rows, tenant] = await Promise.all([
      prisma.call.findMany({
        where: { AND: [callsWhere(tenantId, filter), callScopeWhere(await userScope(request.tenantUser!))] },
        orderBy: { createdAt: "desc" },
        take: MAX,
        select: listSelect,
      }),
      prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true } }),
    ]);
    const KIND: Record<string, string> = { INBOUND: "Entrada", DIRECT: "Directa", OTP: "OTP", AI_AGENT: "Agente IA", FIXED_SCRIPT: "Script fixo" };
    const STATUS: Record<string, string> = {
      COMPLETED: "Concluída", ESCALATED: "Escalada", NO_ANSWER: "Não atendida", BUSY: "Ocupado", FAILED: "Falhou",
      CANCELLED: "Cancelada", IN_PROGRESS: "Em curso", RINGING: "A tocar", DIALING: "A marcar", QUEUED: "Em fila",
    };
    const wb = new ExcelJS.Workbook();
    wb.creator = "Falaí";
    const period = filter.from || filter.to ? `${filter.from ?? "…"} – ${filter.to ?? "…"}` : "todo o histórico";
    addTableSheet(wb, "Chamadas", "Chamadas", `${tenant.name} · ${period} · ${rows.length} chamadas · gerado em ${new Date().toLocaleString("pt-PT")}`, [
      { header: "Data", width: 17, fmt: "datetime" },
      { header: "Tipo", width: 11, fmt: "text" },
      { header: "Número", width: 16, fmt: "text" },
      { header: "Contacto", width: 22, fmt: "text" },
      { header: "Atendida por / agente", width: 22, fmt: "text" },
      { header: "Estado", width: 13, fmt: "text" },
      { header: "Tipificação", width: 28, fmt: "text" },
      { header: "Resultado", width: 14, fmt: "text" },
      { header: "Duração", width: 10, fmt: "secs" },
      { header: "Custo", width: 12, fmt: "money" },
    ], rows.map((r) => {
      const c = mapCall(r);
      const by = c.handledBy ? [c.handledBy.number, c.handledBy.name].filter(Boolean).join(" ") : c.agent?.name || null;
      return [c.createdAt, KIND[c.kind] ?? c.kind, c.party, c.contact?.name ?? null, by, STATUS[c.status] ?? c.status, c.typing ?? null, c.outcome && c.outcome !== c.status ? c.outcome : null, c.durationSecs, c.costCents];
    }));
    return reply
      .header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      .header("Content-Disposition", `attachment; filename="chamadas_${new Date().toISOString().slice(0, 10)}.xlsx"`)
      .send(Buffer.from(await wb.xlsx.writeBuffer()));
  });

  // GET /tenant/calls/:id — detail with transcript turns
  fastify.get<{ Params: { id: string } }>("/:id", { preHandler }, async (request, reply) => {
    const { tenantId } = request.tenantUser!;
    const scope = await userScope(request.tenantUser!);
    const call = await prisma.call.findFirst({
      where: { id: request.params.id, tenantId, ...callScopeWhere(scope) },
      select: {
        id: true, agentId: true, kind: true, contactId: true, toNumber: true, fromNumber: true, status: true,
        outcome: true, failReason: true, durationSecs: true, costCents: true, variables: true, recordingUrl: true,
        startedAt: true, endedAt: true, createdAt: true, transcript: true, formData: true,
        agent: { select: { name: true } },
        contact: { select: { name: true } },
        ticket: { select: { id: true, number: true, subject: true, status: true } },
        turns: {
          orderBy: { seq: "asc" },
          select: { id: true, seq: true, role: true, text: true, sttMs: true, llmMs: true, ttsMs: true, createdAt: true },
        },
      },
    });
    if (call) {
      // Transcrição da gravação (auditoria com IA), as suas métricas e a ficha preenchida na chamada
      const transcript = call.transcript as CallTranscript | null;
      const metrics =
        transcript?.source === "recording"
          ? transcriptMetrics(transcript, (await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { qaForbiddenWords: true } })).qaForbiddenWords)
          : null;
      const extras = { transcript: call.transcript, metrics, formData: call.formData };
      // Saídas marcadas no telefone (DIRECT) também podem ter perna: é lá que fica a tipificação.
      if (call.kind !== "INBOUND" && call.kind !== "DIRECT") return { call: { ...mapCall(call), ...extras } };
      // Chamada de entrada: percurso (pernas), tipificação com a observação e
      // as notas feitas durante a chamada (melhorias 1–3).
      const [extra, legs, notes] = await Promise.all([
        prisma.call.findUnique({
          where: { id: call.id },
          select: { queuedAt: true, answeredAt: true, group: { select: { name: true } } },
        }),
        prisma.callLeg.findMany({
          where: { callId: call.id, tenantId },
          orderBy: { ringStartedAt: "asc" },
          select: {
            id: true, extensionNumber: true, outcome: true, ringStartedAt: true, answeredAt: true, endedAt: true,
            rejectNote: true, typingNote: true, typedAt: true, typedById: true, wrapUpEndsAt: true,
            extension: { select: { displayName: true } },
            rejectReason: { select: { label: true } },
            category: { select: { name: true } },
            subcategory: { select: SUB_PATH_SELECT },
          },
        }),
        prisma.contactNote.findMany({
          where: { callId: call.id, tenantId },
          orderBy: { createdAt: "asc" },
          select: { id: true, body: true, createdAt: true, authorId: true },
        }),
      ]);
      const userIds = [...new Set([...legs.map((l) => l.typedById), ...notes.map((n) => n.authorId)].filter((x): x is string => !!x))];
      const users = new Map(
        (await prisma.tenantUser.findMany({ where: { id: { in: userIds }, tenantId }, select: { id: true, name: true } })).map((u) => [u.id, u.name])
      );
      const secs = (a: Date | null | undefined, b: Date | null | undefined) =>
        a && b ? Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000)) : null;
      const answered = legs.find((l) => l.outcome === "ANSWERED");
      return {
        call: {
          ...mapCall(call),
          ...extras,
          attendance: {
            group: extra?.group?.name ?? null,
            waitSecs: secs(extra?.queuedAt, extra?.answeredAt),
            legs: legs.map((l) => ({
              id: l.id,
              extension: l.extensionNumber,
              agent: l.extension?.displayName ?? null,
              outcome: l.outcome,
              ringStartedAt: l.ringStartedAt,
              responseSecs: secs(l.ringStartedAt, l.answeredAt),
              reason: l.rejectReason?.label ?? l.rejectNote ?? null,
            })),
            typing: answered
              ? {
                  legId: answered.id,
                  category: answered.category?.name ?? null,
                  subcategory: subPathName(answered.subcategory) ?? null,
                  note: answered.typingNote,
                  typedAt: answered.typedAt,
                  typedBy: answered.typedById ? (users.get(answered.typedById) ?? null) : null,
                  // Por tipificar dentro do prazo (tipificação obrigatória).
                  pendingUntil: !answered.typedAt && answered.wrapUpEndsAt && answered.wrapUpEndsAt > new Date() ? answered.wrapUpEndsAt : null,
                }
              : null,
            notes: notes.map((n) => ({ id: n.id, body: n.body, createdAt: n.createdAt, author: users.get(n.authorId) ?? null })),
          },
        },
      };
    }

    // Fallback: chamada do PBX (produto CRM BYO-PBX) — sem turnos de IA
    const pbxCall = await prisma.pbxCall.findFirst({
      where: { id: request.params.id, tenantId, ...pbxCallScopeWhere(scope) },
      select: PBX_CALL_SELECT,
    });
    if (pbxCall) return { call: mapPbxCall(pbxCall) };

    return reply.status(404).send({ error: "Chamada não encontrada" });
  });

  /**
   * GET /tenant/calls/:id/recording — devolve o áudio da gravação.
   *
   * O ficheiro vive fora da árvore pública de propósito: uma gravação é das
   * coisas mais sensíveis que a plataforma guarda, por isso passa por aqui,
   * onde se confirma que a chamada é mesmo deste cliente.
   */
  fastify.get<{ Params: { id: string } }>("/:id/recording", { preHandler }, async (request, reply) => {
    const { tenantId } = request.tenantUser!;
    const call = await prisma.call.findFirst({
      where: { id: request.params.id, tenantId, ...callScopeWhere(await userScope(request.tenantUser!)) },
      select: { recordingUrl: true },
    });
    if (!call?.recordingUrl) return reply.status(404).send({ error: "Gravação não encontrada" });

    const file = await recordingFilePath(call.recordingUrl);
    if (file === "NO_DIR") return reply.status(503).send({ error: "Pasta de gravações não configurada" });
    if (!file) {
      request.log.error({ callId: request.params.id }, "call_recording.path_outside_dir");
      return reply.status(404).send({ error: "Gravação não encontrada" });
    }

    let size: number;
    try {
      size = (await stat(file)).size;
    } catch {
      // A linha diz que há gravação mas o ficheiro não está lá (apagado à mão,
      // pasta trocada, purga). Não é erro do servidor — é uma gravação que
      // deixou de existir.
      request.log.warn({ callId: request.params.id, file }, "call_recording.file_missing");
      return reply.status(404).send({ error: "Gravação não encontrada" });
    }

    return reply
      .type(recordingContentType(call.recordingUrl))
      .header("Content-Length", size)
      .header("Cache-Control", "private, no-store")
      .send(createReadStream(file));
  });

  // POST /tenant/calls — place an outbound call now
  fastify.post("/", { preHandler, config: { feature: "agents" } }, async (request, reply) => {
    const { tenantId } = request.tenantUser!;
    const body = createSchema.parse(request.body);

    const [agent, tenant] = await Promise.all([
      prisma.agent.findFirst({
        where: { id: body.agentId, tenantId, deletedAt: null },
        select: { id: true, status: true, systemPrompt: true, ttsVoiceId: true, maxCallSeconds: true, maxTurnSeconds: true, escalationNumber: true },
      }),
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
          billingModeOverride: true, pricePerMinuteOverrideCents: true,
          plan: { select: { billingMode: true, pricePerMinuteCents: true, pricePerCallCents: true, aiAgentsEnabled: true } },
        },
      }),
    ]);

    if (tenant && !tenant.plan.aiAgentsEnabled) {
      return reply.status(403).send({ error: "O plano actual não inclui agentes de IA" });
    }

    if (!agent) return reply.status(404).send({ error: "Agente não encontrado" });
    if (!agent.ttsVoiceId) return reply.status(422).send({ error: "Agente sem voz — só serve canais de texto" });
    if (agent.status !== "ACTIVE") return reply.status(422).send({ error: "O agente tem de estar ACTIVO para fazer chamadas" });
    if (!tenant) return reply.status(404).send({ error: "Tenant não encontrado" });

    // Resolve a extensão de saída da linha do cliente (antes de reservar saldo)
    let fromExtension: string;
    try {
      fromExtension = await resolveOutboundExtension(tenantId);
    } catch (err) {
      if (err instanceof NoOutboundLineError) {
        return reply.status(422).send({ error: "O cliente não tem nenhuma linha de saída activa. Configure uma linha no backoffice." });
      }
      throw err;
    }

    const price = effectivePrice(tenant);
    const estimatedCents = computeReservation(agent.maxCallSeconds, price);

    const reserved = await reserveBalance(tenantId, estimatedCents);
    if (!reserved) return reply.status(402).send({ error: "Saldo insuficiente" });

    const call = await prisma.call.create({
      data: {
        tenantId,
        agentId: body.agentId,
        toNumber: body.to,
        ...(body.variables !== undefined && { variables: body.variables as Prisma.InputJsonValue }),
        status: "DIALING",
        reservedCents: estimatedCents,
        startedAt: new Date(),
      },
      select: {
        id: true, agentId: true, contactId: true, toNumber: true, fromNumber: true, status: true,
        outcome: true, failReason: true, durationSecs: true, costCents: true, startedAt: true, endedAt: true, createdAt: true,
        agent: { select: { name: true } },
        contact: { select: { name: true } },
      },
    });

    let providerCallId: string;
    try {
      const result = await fastify.telephony.dial({
        fromExtension,
        to: body.to,
        ref: call.id,
        tenantId,
      });
      providerCallId = result.providerCallId;
      await prisma.call.update({ where: { id: call.id }, data: { yeastarCallId: providerCallId } });
    } catch (err) {
      await Promise.all([
        releaseCallReservation(call.id),
        prisma.call.update({ where: { id: call.id }, data: { status: "FAILED", failReason: "Dial error" } }),
      ]);
      fastify.log.error({ err }, "tenant.calls.dial_failed");
      return reply.status(502).send({ error: "Não foi possível iniciar a chamada" });
    }

    await fastify.callEngine.registerCall({
      callId: call.id,
      agentId: body.agentId,
      tenantId,
      toNumber: body.to,
      providerCallId,
      systemPrompt: agent.systemPrompt,
      ttsVoiceId: agent.ttsVoiceId,
      variables: body.variables ?? {},
      maxCallSeconds: agent.maxCallSeconds,
      maxTurnSeconds: agent.maxTurnSeconds,
      escalationNumber: agent.escalationNumber,
      reservedCents: estimatedCents,
      billingMode: price.billingMode,
      pricePerMinuteCents: price.pricePerMinuteCents,
      pricePerCallCents: price.pricePerCallCents,
    });

    return reply.status(202).send({ call: mapCall(call) });
  });

  // POST /tenant/calls/:id/cancel — hang up a call still in progress
  fastify.post<{ Params: { id: string } }>("/:id/cancel", { preHandler, config: { feature: "agents" } }, async (request, reply) => {
    const { tenantId } = request.tenantUser!;
    const existing = await prisma.call.findFirst({
      where: { id: request.params.id, tenantId },
      select: { id: true, status: true, yeastarCallId: true },
    });
    if (!existing) return reply.status(404).send({ error: "Chamada não encontrada" });

    const cancellable = ["QUEUED", "DIALING", "RINGING", "IN_PROGRESS"];
    if (!cancellable.includes(existing.status)) {
      return reply.status(400).send({ error: "Esta chamada já não pode ser cancelada" });
    }

    if (existing.yeastarCallId) {
      try {
        await fastify.telephony.hangup(existing.yeastarCallId);
      } catch (err) {
        fastify.log.warn({ err }, "tenant.calls.cancel_hangup_failed");
      }
    }

    const call = await prisma.call.update({
      where: { id: existing.id },
      data: { status: "CANCELLED", endedAt: new Date() },
      select: {
        id: true, agentId: true, contactId: true, toNumber: true, fromNumber: true, status: true,
        outcome: true, failReason: true, durationSecs: true, costCents: true, startedAt: true, endedAt: true, createdAt: true,
        agent: { select: { name: true } },
        contact: { select: { name: true } },
      },
    });

    return { call: mapCall(call) };
  });

  // ── Chamadas directas (click-to-call, sem agente/IA) ──────────────────────

  // GET /tenant/calls/extensions — extensões do próprio cliente para o dropdown
  // (não expõe extensões de outros clientes no PBX partilhado). Fonte: modelo
  // Extension; TenantLine só para quem ainda não tem extensões (compat §6).
  fastify.get("/extensions", { preHandler, config: { feature: "directCall" } }, async (request) => {
    const { tenantId } = request.tenantUser!;
    const exts = await prisma.extension.findMany({
      where: { tenantId, isActive: true },
      orderBy: [{ isDefault: "desc" }, { number: "asc" }],
      select: { number: true, displayName: true },
    });
    if (exts.length > 0) return { extensions: exts.map((e) => ({ number: e.number, name: e.displayName ?? e.number })) };
    // O motor Asterisk só origina a partir de uma Extension (startAsteriskDirectCall):
    // mostrar-lhe linhas antigas (TenantLine) dava 422 ao ligar. Linhas só no PBX externo.
    if (await getTenantAsterisk(fastify, tenantId)) return { extensions: [] };
    const lines = await prisma.tenantLine.findMany({
      where: { tenantId, isActive: true },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
      select: { extension: true, name: true },
    });
    return { extensions: lines.map((l) => ({ number: l.extension, name: l.name })) };
  });

  // GET /tenant/calls/direct/status/:callId — verifica se uma chamada directa ainda está activa no PBX
  fastify.get<{ Params: { callId: string } }>("/direct/status/:callId", { preHandler, config: { feature: "directCall" } }, async (request, reply) => {
    const { tenantId } = request.tenantUser!;
    try {
      if (await getTenantAsterisk(fastify, tenantId)) {
        return { active: isAsteriskDirectCallActive(request.params.callId) };
      }
      const telephony = await getTenantTelephony(fastify, tenantId);
      const active = await (telephony as YeastarAdapter).isCallActive(request.params.callId);
      return { active };
    } catch (err) {
      fastify.log.warn({ err }, "tenant.calls.direct_status_failed");
      return reply.status(502).send({ error: "Não foi possível verificar o estado da chamada" });
    }
  });

  // POST /tenant/calls/direct — origina uma chamada normal (extensão → número), sem agente
  fastify.post("/direct", { preHandler, config: { feature: "directCall" } }, async (request, reply) => {
    const body = directCallSchema.parse(request.body);
    const admin = request.tenantUser!;
    const { tenantId } = admin;

    // A extensão de origem tem de ser uma extensão (ou linha antiga) activa deste cliente
    const ownLine =
      (await prisma.extension.findFirst({
        where: { tenantId, isActive: true, number: body.fromExtension },
        select: { id: true },
      })) ??
      (await prisma.tenantLine.findFirst({
        where: { tenantId, isActive: true, extension: body.fromExtension },
        select: { id: true },
      }));
    if (!ownLine) {
      return reply.status(422).send({ error: "Extensão de origem inválida — não pertence a nenhuma linha activa deste cliente." });
    }

    fastify.log.info({ action: "direct_call.initiated", from: body.fromExtension, to: body.to, tenantId });

    try {
      const ref = `direct_${Date.now()}`;
      // Com o motor próprio ligado a chamada TEM de sair pelo nosso Asterisk.
      // Antes ia sempre por getTenantTelephony() (Yeastar), o que a mandava
      // para um PBX externo e o telemóvel nunca tocava — ver
      // services/directCall.service.ts.
      // Só os tenants SEM PBX próprio vão pelo nosso Asterisk — ver
      // getTenantAsterisk(). Usar fastify.asterisk directamente atropelava a
      // escolha por tenant.
      const asterisk = await getTenantAsterisk(fastify, tenantId);
      const result = asterisk
        ? await startAsteriskDirectCall({
            asterisk,
            tenantId,
            fromExtension: body.fromExtension,
            to: body.to,
            ref,
            fastify,
            log: fastify.log,
          })
        : await (await getTenantTelephony(fastify, tenantId)).dial({
            fromExtension: body.fromExtension,
            to: body.to,
            ref,
            autoAnswer: "no",
          });

      // Persiste no histórico do CRM para aparecer na lista de chamadas
      prisma.call
        .create({
          data: {
            tenantId,
            kind: "DIRECT",
            toNumber: body.to,
            status: "IN_PROGRESS",
            startedAt: new Date(),
            yeastarCallId: result.providerCallId,
          },
          select: { id: true },
        })
        .catch((err: unknown) => fastify.log.error({ err, tenantId }, "direct_call.persist_failed"));

      return reply.status(202).send({ providerCallId: result.providerCallId, from: body.fromExtension, to: body.to });
    } catch (err) {
      fastify.log.error({ err }, "tenant.calls.direct_dial_failed");
      // Extensão sem telefone registado / inexistente é erro de quem pede, e a
      // mensagem concreta poupa uma ida ao log.
      if (err instanceof DirectCallError) return reply.status(422).send({ error: err.message });
      return reply.status(502).send({ error: "Não foi possível iniciar a chamada. Verifica a extensão e o número." });
    }
  });

  // POST /tenant/calls/direct/hangup — desliga uma chamada directa pelo providerCallId
  fastify.post("/direct/hangup", { preHandler, config: { feature: "directCall" } }, async (request, reply) => {
    const { tenantId } = request.tenantUser!;
    const body = hangupSchema.parse(request.body);
    try {
      const asterisk = await getTenantAsterisk(fastify, tenantId);
      if (asterisk) {
        await hangupAsteriskDirectCall(asterisk, body.providerCallId);
      } else {
        const telephony = await getTenantTelephony(fastify, tenantId);
        await telephony.hangup(body.providerCallId);
      }

      // Fecha o registo da chamada directa (fire-and-forget)
      prisma.call
        .updateMany({
          where: { tenantId, yeastarCallId: body.providerCallId, kind: "DIRECT", status: "IN_PROGRESS" },
          data: { status: "COMPLETED", endedAt: new Date() },
        })
        .catch((err: unknown) => fastify.log.warn({ err }, "direct_call.close_failed"));

      return { ok: true };
    } catch (err) {
      fastify.log.warn({ err }, "tenant.calls.direct_hangup_failed");
      return reply.status(502).send({ error: "Não foi possível desligar a chamada" });
    }
  });
};
