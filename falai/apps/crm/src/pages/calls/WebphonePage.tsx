import { useEffect, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PhoneCall, PhoneOff, Mic, MicOff, Delete, Pause, Play, Headphones, Minimize2, Maximize2 } from 'lucide-react';
import { telephonyApi, rejectReasonsApi, supervisionApi, pauseReasonsApi, callTypingApi } from '@/lib/api';
import { useWebphone, type RegistrationState } from '@/contexts/WebphoneContext';
import { useAuth } from '@/contexts/AuthContext';
import { Header } from '@/components/layout/Header';
import { Button } from '@/components/ui/Button';
import { Select, Textarea } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { TypingModal, UntypedList } from './TypingPanel';
import { CallerPanel } from '@/components/calls/CallerPanel';
import { Card } from '@/components/ui/Card';
import { PageSpinner } from '@/components/ui/Spinner';
import { clsx } from '@/lib/utils';
import { useToast } from '@/contexts/ToastContext';
import { isConfigAdmin } from '@/lib/roles';

const DIAL_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

const REGISTRATION_LABEL: Record<RegistrationState, string> = {
  unregistered: 'webphone.status.unregistered',
  registering: 'webphone.status.registering',
  registered: 'webphone.status.registered',
  failed: 'webphone.status.failed',
};

const REGISTRATION_COLOR: Record<RegistrationState, string> = {
  unregistered: 'text-gray-500',
  registering: 'text-amber-600',
  registered: 'text-green-600',
  failed: 'text-red-600',
};

const OTHER = '__other__';

/**
 * Motivo obrigatório antes de recusar (relatórios de atendimento). A recusa só
 * segue depois de escolhido o motivo; se a chamada deixar de tocar entretanto,
 * o modal fecha e nada se envia.
 */
function RejectReasonModal({ open, legId, onCancel, onRejected }: {
  open: boolean;
  legId: string | null;
  onCancel: () => void;
  onRejected: () => void;
}) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const { data: reasons } = useQuery({
    queryKey: ['reject-reasons'],
    queryFn: () => rejectReasonsApi.list(),
    enabled: open,
  });

  useEffect(() => {
    if (open) { setChoice(''); setNote(''); }
  }, [open]);

  const valid = choice === OTHER ? note.trim().length > 0 : choice !== '';

  const confirm = async () => {
    setSaving(true);
    try {
      // Sem perna (chamada interna, não veio pelo router de entrada) não há
      // onde gravar: recusa-se na mesma. Um erro ao gravar também não pode
      // deixar o telefone a tocar.
      if (legId) {
        await rejectReasonsApi
          .saveForLeg(legId, choice === OTHER ? { note: note.trim() } : { reasonId: choice })
          .catch(() => {});
      }
    } finally {
      setSaving(false);
      onRejected();
    }
  };

  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={t('webphone.rejectReasonTitle')}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button>
          <Button variant="danger" disabled={!valid} loading={saving} onClick={() => void confirm()}>
            {t('webphone.reject')}
          </Button>
        </>
      }
    >
      <div className="space-y-2">
        {[...(reasons ?? []).map((r) => ({ id: r.id, label: r.label })), { id: OTHER, label: t('webphone.rejectOther') }].map((r) => (
          <label key={r.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
            <input type="radio" name="reject-reason" value={r.id} checked={choice === r.id} onChange={() => setChoice(r.id)} />
            {r.label}
          </label>
        ))}
        {choice === OTHER && (
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('webphone.rejectOtherPlaceholder')} rows={2} maxLength={500} autoFocus />
        )}
      </div>
    </Modal>
  );
}

export function WebphonePage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const {
    extensionId,
    registration,
    callState,
    remoteIdentity,
    incomingLegId,
    incomingQueueWaitSecs,
    incomingLine,
    error,
    selectExtension,
    call,
    answer,
    hangup,
    reject,
    supervising,
    supervisedMode,
    mute,
    unmute,
    sendDTMF,
  } = useWebphone();

  const [target, setTarget] = useState('');
  const [muted, setMuted] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  // Minimizado: o telefone vai para um cartão no canto e o resto do ecrã fica
  // para o cliente, o script e a ficha. A coluna só se esconde (não desmonta).
  const [minimized, setMinimized] = useState(false);
  const qc = useQueryClient();
  const { error: toastError } = useToast();
  // Pausa (melhoria 4): em pausa a extensão não recebe chamadas de entrada.
  const { data: pause } = useQuery({
    queryKey: ['agent-pause', extensionId],
    queryFn: () => supervisionApi.pause(extensionId!),
    enabled: extensionId !== null,
  });
  // Motivos de pausa (fase 5): se o cliente os definiu, pausar pede o motivo.
  const { data: pauseReasons = [] } = useQuery({ queryKey: ['pause-reasons'], queryFn: () => pauseReasonsApi.list(), retry: false });
  const togglePause = useMutation({
    mutationFn: (reasonId?: string) => supervisionApi.setPause(extensionId!, !pause?.paused, reasonId),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['agent-pause', extensionId] }),
    onError: (e: Error) => toastError(e.message),
  });
  const [typingLegId, setTypingLegId] = useState<string | null>(null);
  // Chamada de entrada atendida aqui: quando acabar, abre a tipificação.
  const answeredLegRef = useRef<string | null>(null);

  const { data: extensions, isLoading: loadingExt } = useQuery({
    queryKey: ['telephony', 'extensions'],
    queryFn: telephonyApi.listExtensions,
  });

  // Liga-se à extensão do utilizador. Só OWNER/ADMIN podem escolher outra
  // (a API recusa as credenciais de extensões alheias aos restantes).
  const canPickAny = isConfigAdmin(user?.role);
  const ownExtensionId = user?.extensionId ?? null;
  useEffect(() => {
    if (!extensionId && ownExtensionId && extensions?.some((e) => e.id === ownExtensionId)) {
      void selectExtension(ownExtensionId);
    }
  }, [extensions, extensionId, ownExtensionId, selectExtension]);
  const visibleExtensions = canPickAny ? extensions ?? [] : (extensions ?? []).filter((e) => e.id === ownExtensionId);

  const inCall = callState === 'in-call' || callState === 'calling' || callState === 'ringing';
  const incoming = callState === 'incoming';

  // A chamada deixou de tocar (atendeu noutro aparelho, quem ligou desistiu…).
  useEffect(() => {
    if (!incoming) setRejecting(false);
  }, [incoming]);

  // Saída atendida (marcada aqui): hora do atendimento. A perna só existe
  // depois de o Asterisk entregar o registo no fim da chamada.
  const outboundAnsweredRef = useRef<number | null>(null);
  const [awaitOutboundSince, setAwaitOutboundSince] = useState<number | null>(null);

  useEffect(() => {
    if (callState === 'in-call' && incomingLegId) answeredLegRef.current = incomingLegId;
    if (callState === 'in-call' && !incomingLegId && outboundAnsweredRef.current === null) outboundAnsweredRef.current = Date.now();
    if (callState === 'ended' && answeredLegRef.current) {
      setTypingLegId(answeredLegRef.current);
      answeredLegRef.current = null;
    }
    if (callState === 'ended' && outboundAnsweredRef.current !== null) {
      setAwaitOutboundSince(outboundAnsweredRef.current);
      outboundAnsweredRef.current = null;
    }
    if (callState === 'idle' || callState === 'incoming') outboundAnsweredRef.current = null;
  }, [callState, incomingLegId]);

  // Fim de uma saída atendida: espera pela perna (alguns segundos) e abre a tipificação.
  useEffect(() => {
    if (awaitOutboundSince === null || !extensionId) return;
    let cancelled = false;
    let tries = 0;
    const look = async () => {
      if (cancelled) return;
      tries++;
      const legs = await callTypingApi.untyped(extensionId).catch(() => []);
      if (cancelled) return;
      // A perna começa na hora do atendimento; folga para a diferença de relógios.
      const leg = legs.find((l) => l.direction === 'outbound' && new Date(l.at).getTime() >= awaitOutboundSince - 60_000);
      if (leg) {
        setTypingLegId(leg.id);
        void qc.invalidateQueries({ queryKey: ['untyped-legs', extensionId] });
        setAwaitOutboundSince(null);
      } else if (tries < 8) {
        timer = setTimeout(() => void look(), 1500);
      } else {
        // Sem categorias no cliente (ou o registo não chegou): não há nada a tipificar.
        setAwaitOutboundSince(null);
      }
    };
    let timer = setTimeout(() => void look(), 1000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [awaitOutboundSince, extensionId, qc]);

  // Bem à vista: o agente pode estar em várias linhas e tem de saber qual atende.
  const lineBanner = (compact: boolean) =>
    incomingLine && (incoming || callState === 'in-call') && (
      <div className={clsx('flex items-center gap-3 bg-indigo-600 text-white', compact ? 'px-3 py-2' : 'rounded-lg px-4 py-3 shadow')}>
        {!compact && <PhoneCall className="h-5 w-5 shrink-0" />}
        <div className="min-w-0">
          <p className={clsx('uppercase tracking-wide text-indigo-100', compact ? 'text-[10px]' : 'text-xs')}>{t('webphone.line')}</p>
          <p className={clsx('truncate font-bold', compact ? 'text-sm' : 'text-xl')}>{incomingLine}</p>
        </div>
      </div>
    );
  const panelNumber = target.trim() || remoteIdentity;

  function toggleMute() {
    if (muted) unmute();
    else mute();
    setMuted((m) => !m);
  }

  if (loadingExt) return (<><Header title={t('webphone.title')} /><PageSpinner /></>);

  return (
    <>
      <Header title={t('webphone.title')} />

      <div className="p-6 flex flex-col gap-6 lg:flex-row lg:items-start">
      <div className={clsx('w-full max-w-md space-y-6', minimized && 'hidden')}>
        <Card>
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-gray-900">{t('webphone.selectExtension')}</h2>
            <Button size="sm" variant="ghost" icon={<Minimize2 className="h-3.5 w-3.5" />} onClick={() => setMinimized(true)}>
              {t('webphone.minimize')}
            </Button>
          </div>
          {visibleExtensions.length === 0 ? (
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-4 py-3 text-sm text-amber-800">
              {t(canPickAny ? 'webphone.noLine' : 'webphone.noOwnExtension')}
            </div>
          ) : (
            <Select
              value={extensionId ?? ''}
              onChange={(e) => selectExtension(e.target.value)}
              disabled={inCall || incoming || !canPickAny}
            >
              {!extensionId && <option value="" disabled>—</option>}
              {visibleExtensions.map((ext) => (
                <option key={ext.id} value={ext.id}>
                  {ext.number}{ext.displayName && ext.displayName !== ext.number ? ` — ${ext.displayName}` : ''}
                </option>
              ))}
            </Select>
          )}

          <p className={clsx('mt-3 text-xs font-medium', REGISTRATION_COLOR[registration])}>
            {t(REGISTRATION_LABEL[registration])}
          </p>
          {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
          {extensionId && (
            <div className="mt-3 flex items-center justify-between gap-3 border-t border-gray-100 pt-3">
              <p className="text-xs text-gray-500">
                {pause?.paused ? t('webphone.pausedHint') : t('webphone.availableHint')}
                {pause?.reason && <span className="font-medium text-gray-700"> · {pause.reason.label}</span>}
              </p>
              {!pause?.paused && pauseReasons.length > 0 ? (
                <select
                  className="rounded-lg border border-gray-300 bg-white px-2 py-1.5 text-sm text-gray-700"
                  value=""
                  disabled={togglePause.isPending}
                  onChange={(e) => e.target.value && togglePause.mutate(e.target.value)}
                  aria-label={t('webphone.pause')}
                >
                  <option value="">{t('webphone.pauseWithReason')}</option>
                  {pauseReasons.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                </select>
              ) : (
                <Button
                  size="sm"
                  variant={pause?.paused ? 'primary' : 'outline'}
                  icon={pause?.paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                  loading={togglePause.isPending}
                  onClick={() => togglePause.mutate(undefined)}
                >
                  {pause?.paused ? t('webphone.resume') : t('webphone.pause')}
                </Button>
              )}
            </div>
          )}
        </Card>

        {(supervising || supervisedMode) && (
          <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            <Headphones className="h-4 w-4" />
            {supervising ? t('webphone.supervising') : t(`webphone.supervised.${supervisedMode}`)}
          </div>
        )}

        {lineBanner(false)}

        <Card>
          {incoming ? (
            <div className="flex flex-col items-center gap-4 py-4">
              <p className="text-sm text-gray-600">{t('webphone.incomingCall')}</p>
              <p className="text-lg font-semibold text-gray-900">{remoteIdentity}</p>
              {incomingQueueWaitSecs !== null && (
                <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-medium text-amber-800">
                  {t('webphone.fromQueue', { wait: `${Math.floor(incomingQueueWaitSecs / 60)}:${String(incomingQueueWaitSecs % 60).padStart(2, '0')}` })}
                </span>
              )}
              <div className="flex gap-3">
                <Button variant="danger" icon={<PhoneOff className="h-4 w-4" />} onClick={() => setRejecting(true)}>
                  {t('webphone.reject')}
                </Button>
                <Button icon={<PhoneCall className="h-4 w-4" />} onClick={answer}>
                  {t('webphone.answer')}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <input
                type="text"
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                disabled={inCall}
                placeholder={t('webphone.dialPlaceholder')}
                className="w-full mb-4 rounded-lg border border-gray-300 px-4 py-2.5 text-center text-lg tracking-wide focus:outline-none focus:ring-2 focus:ring-blue-500"
              />

              <div className="grid grid-cols-3 gap-2 mb-4">
                {DIAL_KEYS.map((key) => (
                  <button
                    key={key}
                    onClick={() => (inCall ? sendDTMF(key) : setTarget((t) => t + key))}
                    className="h-12 rounded-lg bg-gray-100 hover:bg-gray-200 text-lg font-medium text-gray-800 transition-colors"
                  >
                    {key}
                  </button>
                ))}
              </div>

              {inCall && (
                <div className="mb-4 rounded-lg bg-green-50 border border-green-200 px-4 py-3 text-sm text-green-700 text-center">
                  {t(`webphone.callState.${callState}`)} {remoteIdentity}
                </div>
              )}

              <div className="flex items-center justify-center gap-3">
                {!inCall && (
                  <Button
                    icon={<PhoneCall className="h-4 w-4" />}
                    disabled={registration !== 'registered' || !target.trim()}
                    onClick={() => call(target)}
                  >
                    {t('webphone.call')}
                  </Button>
                )}
                {inCall && (
                  <>
                    <Button variant="outline" icon={muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />} onClick={toggleMute}>
                      {muted ? t('webphone.unmute') : t('webphone.mute')}
                    </Button>
                    <Button variant="danger" icon={<PhoneOff className="h-4 w-4" />} onClick={hangup}>
                      {t('webphone.hangup')}
                    </Button>
                  </>
                )}
                {!inCall && target && (
                  <Button variant="ghost" icon={<Delete className="h-4 w-4" />} onClick={() => setTarget((t) => t.slice(0, -1))}>
                    {t('webphone.clear')}
                  </Button>
                )}
              </div>
            </>
          )}
        </Card>
      </div>
      {/* Painel do cliente (melhoria 3): no toque e durante a chamada; ao
          recusar, não atender ou desligar, a sessão acaba e o painel fecha. */}
      {incomingLegId && (incoming || callState === 'in-call') && <CallerPanel key={incomingLegId} legId={incomingLegId} wide={minimized} />}
      {/* Sem perna (saída, callback, ou entrada de um PBX próprio): o mesmo painel
          pelo número — o marcado ou, se a chamada veio de fora do teclado, o da sessão. */}
      {!incomingLegId && (inCall || incoming) && panelNumber && <CallerPanel key={`num-${panelNumber}`} number={panelNumber} wide={minimized} />}
      </div>
      {/* Em cima à direita: em baixo ficam os toasts e o aviso de callback, que o tapavam. */}
      {minimized && (
        <div className="fixed top-16 right-4 z-40 w-72 overflow-hidden rounded-xl border border-gray-200 bg-white shadow-xl">
          {lineBanner(true)}
          <div className="flex items-center gap-2 px-3 py-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-gray-900">{incoming || inCall ? remoteIdentity : t(REGISTRATION_LABEL[registration])}</p>
              {(incoming || inCall) && <p className="text-xs text-gray-500">{t(incoming ? 'webphone.incomingCall' : `webphone.callState.${callState}`)}</p>}
            </div>
            <Button size="sm" variant="ghost" icon={<Maximize2 className="h-3.5 w-3.5" />} onClick={() => setMinimized(false)} aria-label={t('webphone.expand')} />
          </div>
          {(incoming || inCall) && (
            <div className="flex gap-2 px-3 pb-3">
              {incoming ? (
                <>
                  <Button size="sm" variant="danger" className="flex-1" icon={<PhoneOff className="h-3.5 w-3.5" />} onClick={() => setRejecting(true)}>{t('webphone.reject')}</Button>
                  <Button size="sm" className="flex-1" icon={<PhoneCall className="h-3.5 w-3.5" />} onClick={answer}>{t('webphone.answer')}</Button>
                </>
              ) : (
                <>
                  <Button size="sm" variant="outline" className="flex-1" icon={muted ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />} onClick={toggleMute}>
                    {muted ? t('webphone.unmute') : t('webphone.mute')}
                  </Button>
                  <Button size="sm" variant="danger" className="flex-1" icon={<PhoneOff className="h-3.5 w-3.5" />} onClick={hangup}>{t('webphone.hangup')}</Button>
                </>
              )}
            </div>
          )}
        </div>
      )}
      <div className="px-6 pb-6">
        <UntypedList extensionId={extensionId} onPick={setTypingLegId} />
      </div>
      <TypingModal legId={typingLegId} onClose={() => setTypingLegId(null)} />
      <RejectReasonModal
        open={rejecting}
        legId={incomingLegId}
        onCancel={() => setRejecting(false)}
        onRejected={() => { setRejecting(false); reject(); }}
      />
    </>
  );
}
