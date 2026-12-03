// ─── Admin ────────────────────────────────────────────────────────────────────

export type AdminRole = 'SUPERADMIN' | 'OPERATOR' | 'FINANCE' | 'SUPPORT';
export type TenantStatus = 'TRIAL' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
export type AgentStatus = 'DRAFT' | 'PENDING_REVIEW' | 'ACTIVE' | 'PAUSED' | 'BLOCKED';
export type AgentReviewStatus = 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'BLOCKED';
export type CallStatus =
  | 'QUEUED' | 'DIALING' | 'RINGING' | 'IN_PROGRESS'
  | 'COMPLETED' | 'NO_ANSWER' | 'BUSY' | 'FAILED' | 'CANCELLED' | 'ESCALATED';

export type CallStats = Record<'total' | CallStatus, number>;
export type CampaignStatus = 'DRAFT' | 'SCHEDULED' | 'RUNNING' | 'PAUSED' | 'DONE' | 'CANCELLED';
export type CampaignMode = 'VOICE_AI' | 'FIXED_SCRIPT';
export type TransactionType = 'TOPUP' | 'CALL_CHARGE' | 'SMS_CHARGE' | 'TEXT_CHARGE' | 'REFUND' | 'ADJUSTMENT' | 'MONTHLY_FEE' | 'QA_CHARGE';

export interface AdminUser {
  id: string;
  name: string;
  email: string;
  role: AdminRole;
  twoFaEnabled: boolean;
}

export interface AdminLoginResponse {
  token: string;
  requiresTwoFactor: boolean;
  /** 2FA ainda por activar (obrigatória no backoffice): QR e chave para a app. */
  setup?: { secret: string; qrCode: string };
  user: AdminUser;
}

// ─── Tenant ───────────────────────────────────────────────────────────────────

export type ProductType = 'VOICE_AI' | 'CRM_BYO_PBX' | 'API_BYOM';

export type BillingMode = 'PER_MINUTE' | 'PER_SECOND' | 'PER_CALL';

export interface Product {
  id: string;
  name: string;
  description: string | null;
  baseType: ProductType;
  aiAgentsEnabled: boolean;
  clinicEnabled: boolean;
  smsEnabled: boolean;
  monthlyFeeCents: number;
  isActive: boolean;
  planCount: number;
}

export type ProductInput = Omit<Product, 'id' | 'planCount'>;

export interface Plan {
  id: string;
  name: string;
  productId: string | null;
  productType: ProductType;
  aiAgentsEnabled: boolean;
  clinicEnabled: boolean;
  smsEnabled: boolean;
  billingMode: BillingMode;
  pricePerMinCents: number;
  pricePerCallCents: number;
  pricePerSmsCents: number;
  pricePerTextMessageCents: number;
  monthlyFeeCents: number;
  maxAgents: number;
  maxConcurrentCalls: number;
  isActive: boolean;
}

export type FeatureKey =
  | 'agents'
  | 'campaigns'
  | 'contacts'
  | 'calls'
  | 'directCall'
  | 'otpCall'
  | 'webphone'
  | 'wallet'
  | 'team'
  | 'developers'
  | 'reports'
  | 'sms'
  | 'telephony'
  | 'inbox'
  | 'tickets'
  | 'quality'
  | 'qualityAi'
  | 'knowledge'
  | 'teamChat';

export type TenantFeatures = Record<FeatureKey, boolean>;

export interface TenantLine {
  id: string;
  tenantId: string;
  name: string;
  extension: string;
  phoneNumber: string | null;
  isDefault: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TenantLineInput {
  name: string;
  extension: string;
  phoneNumber?: string;
  isDefault?: boolean;
  isActive?: boolean;
}

export type TenantRole = 'OWNER' | 'ADMIN' | 'MANAGER' | 'SUPERVISOR' | 'MEMBER' | 'VIEWER' | 'AUDITOR';

export interface TenantUser {
  id: string;
  name: string;
  email: string;
  role: TenantRole;
  /** Perfil de acesso ao CRM. Null = sem restrição além da função. */
  accessProfileId?: string | null;
  lastLoginAt: string | null;
  twoFaEnabled?: boolean;
  createdAt?: string;
}

/** none = não vê o módulo; read = só consulta; write = acesso completo */
export type AccessLevel = 'none' | 'read' | 'write';

/** Chaves de um perfil: as features e o Dashboard (que não é feature do tenant). */
export type ProfileKey = FeatureKey | 'dashboard';

export interface AccessProfile {
  id: string;
  name: string;
  description: string | null;
  permissions: Record<ProfileKey, AccessLevel>;
  createdAt: string;
  updatedAt: string;
  _count: { users: number };
}

export interface AccessProfileInput {
  name: string;
  description?: string | null;
  permissions: Partial<Record<ProfileKey, AccessLevel>>;
}

export type ModelProtocol = 'FALAI_TURN' | 'OPENAI_CHAT' | 'ANTHROPIC_MESSAGES';

/**
 * Modelo de inferência do próprio cliente (produto API_BYOM). Ele treina onde
 * quiser; connosco regista o endereço. Segredos nunca voltam na API.
 */
export interface TenantModel {
  id: string;
  tenantId: string;
  name: string;
  endpointUrl: string;
  protocol: ModelProtocol;
  modelName: string | null;
  authType: string;
  timeoutMs: number;
  maxReplyChars: number;
  status: AgentStatus;
  approvedBy: string | null;
  lastHealthAt: string | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  violations: number;
  createdAt: string;
  updatedAt: string;
  tenant?: { id: string; name: string };
  _count?: { agents: number };
  agents?: Array<{ id: string; name: string; status: AgentStatus }>;
}

/** Chave de API de um cliente, vista do backoffice. A chave em claro só existe na resposta de criação. */
export interface TenantApiKey {
  id: string;
  label: string;
  prefix: string;
  scopes: string[];
  /** Origens permitidas (IP ou CIDR). Vazio = qualquer origem. */
  allowedCidrs: string[];
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface TenantUserInput {
  name: string;
  email: string;
  password: string;
  role?: TenantRole;
  accessProfileId?: string | null;
}

export interface Tenant {
  id: string;
  name: string;
  /** Logo mostrado no CRM do cliente (data URL). Null = logo da Comunica. */
  logoDataUrl?: string | null;
  email: string;
  phone: string;
  nif: string | null;
  status: TenantStatus;
  balanceCents: number;
  creditLimitCents: number;
  webhookUrl: string | null;
  /** Endereço próprio no CRM (credito → credito.falai.ao). Null = só os domínios gerais. */
  subdomain?: string | null;
  crmUrl?: string | null;
  onboardingCompletedAt: string | null;
  planId: string;
  plan: Plan;
  maxConcurrentCalls: number;
  /** Grupos de linhas, ex. { COBRANCA: 6, MARKETING: 6 }. Vazio = sem grupos. */
  lineGroupLimits?: Record<string, number>;
  defaultLineGroup?: string | null;
  /** Voz do script fixo por grupo, ex. { MARKETING: 'elevenlabs:<id>' }. */
  lineGroupVoices?: Record<string, string>;
  features?: TenantFeatures;
  featureOverrides?: Partial<TenantFeatures>;
  /** Funcionalidades que o plano desliga e nenhum override liga. */
  lockedByPlan?: FeatureKey[];
  billingModeOverride?: BillingMode | null;
  /** Preço por minuto próprio do cliente, em cêntimos. Null = usa o do plano. */
  pricePerMinuteOverrideCents?: number | null;
  recordCalls?: boolean;
  recordingAnnounce?: boolean;
  missedCallSms?: boolean;
  missedCallSmsText?: string | null;
  /** Análise IA dos relatórios (melhoria 6). */
  aiReportDailyLimit?: number;
  aiReportUsageMonth?: { analyses: number; inputTokens: number; outputTokens: number; costUsd: number };
  /** Auditoria de chamadas com IA: preço por minuto transcrito (0 = grátis). */
  qaAiPricePerMinCents?: number;
  lines?: TenantLine[];
  users?: TenantUser[];
  createdAt: string;
  _count?: {
    calls: number;
    agents: number;
    contacts: number;
  };
}

// ─── Agent ───────────────────────────────────────────────────────────────────

export interface Agent {
  id: string;
  tenantId: string;
  tenantName: string;
  name: string;
  objective: string;
  systemPrompt: string;
  status: AgentStatus;
  reviewStatus: AgentReviewStatus;
  language: string;
  maxCallSeconds: number;
  reviewRejectionReason: string | null;
  submittedAt: string;
  createdAt: string;
  updatedAt: string;
  tenant: { name: string; id: string };
}

// ─── Call ────────────────────────────────────────────────────────────────────

export interface Call {
  id: string;
  tenantId: string;
  agentId: string;
  to: string;
  status: CallStatus;
  outcome: string | null;
  durationSecs: number | undefined;
  costCents: number | undefined;
  providerCostCents: number | undefined;
  failReason: string | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  tenant: { name: string };
  agent: { name: string };
  turns?: CallTurn[];
}

// ─── Campaign ────────────────────────────────────────────────────────────────

export interface Campaign {
  id: string;
  name: string;
  mode: CampaignMode;
  status: CampaignStatus;
  agentName: string | null;
  totalContacts: number;
  completed: number;
  failedCount: number;
  throttlePerMinute: number;
  createdAt: string;
  updatedAt: string;
}

export interface CampaignDetail extends Omit<Campaign, 'totalContacts' | 'completed' | 'failedCount'> {
  scriptText: string | null;
  scheduleJson: { mode?: 'NOW' | 'WINDOW'; startHour?: number; endHour?: number; timezone?: string; days?: number[]; daysOfWeek?: number[] } | null;
  retryPolicy: { maxAttempts?: number; retryDelayMinutes?: number; delayMinutes?: number } | null;
  summary: string | null;
  contactStatuses: Partial<Record<'PENDING' | 'QUEUED' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED' | 'OPTED_OUT' | 'SKIPPED', number>>;
  calls: { total: number; answered: number; totalDurationSecs: number; avgDurationSecs: number; totalCostCents: number };
  recentContacts: {
    id: string; name: string | null; phone: string; status: string; attempts: number; updatedAt: string;
    callId: string | null; callStatus: CallStatus | null; outcome: string | null;
    durationSecs: number | null; costCents: number | null;
  }[];
}

export interface CallTurn {
  id: string;
  seq: number;
  role: 'assistant' | 'user';
  text: string;
  sttMs: number | null;
  llmMs: number | null;
  ttsMs: number | null;
  playMs: number | null;
  createdAt: string;
}

// ─── Finance ─────────────────────────────────────────────────────────────────

export interface FinanceSummary {
  revenueCents: number;
  subscriptionRevenueCents: number;
  callRevenueCents: number;
  providerCostCents: number;
  marginCents: number;
  marginPct: number;
  totalCalls: number;
  totalMinutes: number;
  chartData: FinanceChartPoint[];
}

export interface FinanceChartPoint {
  date: string;
  revenueCents: number;
  costCents: number;
  marginCents: number;
  calls: number;
}

export interface MarginRow {
  tenantId: string;
  tenantName: string;
  revenueCents: number;
  costCents: number;
  marginCents: number;
  marginPct: number;
  calls: number;
}

export interface ProviderTopUp {
  id: string;
  amountCents: number;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface ProviderBalance {
  costPerCallCents: number;
  purchasedCents: number;
  spentCents: number;
  remainingCents: number;
  topups: ProviderTopUp[];
}

export interface WalletTransaction {
  id: string;
  tenantId: string;
  type: TransactionType;
  amountCents: number;
  balanceAfterCents: number;
  notes: string | null;
  createdBy: string | null;
  createdAt: string;
  tenant: { name: string };
}

// ─── Dashboard ───────────────────────────────────────────────────────────────

export interface AdminDashboardMetrics {
  tenantsActive: number;
  tenantsTotal: number;
  callsToday: number;
  minutesToday: number;
  revenueToday: number;
  marginToday: number;
  agentsPendingReview: number;
  concurrentNow: number;
  concurrentCapacity: number;
  liveCalls: LiveCall[];
  chartData: { date: string; calls: number; revenue: number }[];
}

export interface LiveCall {
  id: string;
  tenantName: string;
  agentName: string;
  to: string;
  status: CallStatus;
  durationSecs: number;
  startedAt: string;
}

// ─── System ──────────────────────────────────────────────────────────────────

export interface SystemSetting {
  key: string;
  value: string;
  isSecret: boolean;
  updatedBy: string | null;
  updatedAt: string;
}

export interface SystemEvent {
  id: string;
  severity: 'info' | 'warning' | 'error';
  source: string;
  message: string;
  payload: unknown;
  createdAt: string;
}

export interface ProviderHealth {
  name: string;
  status: 'ok' | 'degraded' | 'down' | 'unknown';
  latencyMs: number | null;
  detail: string | null;
}

export interface HealthStatus {
  providers: ProviderHealth[];
  concurrentCalls: number;
  concurrentCapacity: number;
  recentEvents: SystemEvent[];
}

// ─── Audit ───────────────────────────────────────────────────────────────────

export interface AuditLog {
  id: string;
  actorType: 'ADMIN' | 'TENANT_USER' | 'API_KEY' | 'SYSTEM';
  actorId: string;
  tenantId: string | null;
  action: string;
  targetType: string;
  targetId: string;
  before: unknown;
  after: unknown;
  ip: string | null;
  createdAt: string;
}

// ─── Trunk SIP (módulo PBX nativo) ───────────────────────────────────────────

export interface TrunkDid {
  id: string;
  did: string;
  name: string | null;
}

export interface Trunk {
  id: string;
  tenantId: string | null;
  shared: boolean;
  name: string;
  enabled: boolean;
  itspTemplate: string;
  type: 'REGISTER' | 'PEER';
  transport: 'UDP' | 'TCP' | 'TLS';
  host: string;
  port: number;
  domain: string | null;
  authUser: string;
  authName: string | null;
  secretSet: boolean;
  outboundProxy: string | null;
  codecs: string[];
  dtmfMode: string;
  dtmfFmtp: string;
  authErrorCodes: string;
  authRegAttempts: number;
  regRetryIntervalS: number;
  callRestriction: string;
  maxConcurrent: number | null;
  voipFlags: Record<string, unknown> | null;
  sipHeaders: Record<string, unknown> | null;
  dids: TrunkDid[];
  createdAt: string;
  updatedAt: string;
}

// ─── Pagination ──────────────────────────────────────────────────────────────

export interface Paginated<T> {
  data: T[];
  total: number;
  page: number;
  perPage: number;
  stats?: CallStats;
}

// ─── Estado do motor SIP próprio (Asterisk) ──────────────────────────────────
// Motor de telefonia da plataforma, trunk directo à operadora.

export type TrunkRegistrationStatus = 'REGISTERED' | 'NOT_REGISTERED' | 'UNKNOWN';

export interface EngineTrunkStatus {
  name: string;
  status: TrunkRegistrationStatus;
  serverUri: string | null;
  username: string | null;
  expirationSecs: number | null;
}

/**
 * Estado de um trunk de peering (IP-to-IP). Não se regista, por isso nunca
 * aparece em `trunks` — o sinal de vida é o OPTIONS que mandamos de minuto a
 * minuto e a resposta que vem (ou não vem) do outro lado.
 */
export interface EnginePeerStatus {
  endpoint: string;
  trunkName: string;
  tenantId: string | null;
  host: string;
  status: 'REACHABLE' | 'UNREACHABLE' | 'UNKNOWN';
  uri: string | null;
  latencyMs: number | null;
}

export interface EngineStatus {
  engineReachable: boolean;
  version: string | null;
  trunks: EngineTrunkStatus[];
  peers: EnginePeerStatus[];
  activeCalls: number | null;
  error: string | null;
  checkedAt: string;
}

// ─── Pool WhatsApp Active/Standby ────────────────────────────────────────────

export type WaPoolStatus = 'ACTIVE' | 'DEGRADED' | 'STANDBY' | 'FAILED' | 'DISABLED';

export interface TenantWhatsappPool {
  poolUrl: string;
  numbers: {
    id: string;
    name: string;
    displayPhone: string | null;
    verifiedName: string | null;
    phoneNumberId: string | null;
    enabled: boolean;
    status: WaPoolStatus | null;
    priority: number | null;
    failCount: number;
    lastCheckAt: string | null;
    lastError: string | null;
    statusAt: string | null;
    createdAt: string;
  }[];
  events: { id: string; severity: string; message: string; createdAt: string }[];
}

// ─── IVR e rotas de entrada (geridos por tenant) ─────────────────────────────
export type IvrDestType = 'EXTENSION' | 'GROUP' | 'IVR';

export interface IvrOption {
  digit: string;
  destType: IvrDestType;
  destValue: string;
}

export interface IvrMenu {
  id: string;
  name: string;
  greeting: string;
  greetingAudio?: boolean; // saudação é um ficheiro carregado (não TTS)
  welcomeAudio?: boolean; // boas-vindas carregadas, tocadas uma vez antes da saudação
  options: IvrOption[];
  timeoutSecs: number;
  maxRetries: number;
}

export interface InboundRoute {
  id: string;
  name: string;
  trunkId: string;
  trunkName: string;
  didPattern: string;
  destType: IvrDestType | 'AI_AGENT';
  destValue: string;
}

export interface RoutingOptions {
  extensions: { number: string; displayName: string | null }[];
  groups: { id: string; name: string }[];
  trunks: { id: string; name: string }[];
}

/** Extensão do PBX nativo — a mesma que o cliente vê no CRM (Telefonia → Extensões). */
export interface TenantExtension {
  id: string;
  number: string;
  callerId: string;
  displayName: string | null;
  sipAuthUser: string;
  isActive: boolean;
  isDefault: boolean;
  /** Atende sozinha as chamadas de entrada. */
  autoAnswer?: boolean;
  phoneNumber: string | null;
  createdAt: string;
}

export interface TenantExtensionInput {
  number?: string;
  displayName?: string | null;
  callerId?: string;
  phoneNumber?: string | null;
  isActive?: boolean;
  isDefault?: boolean;
  autoAnswer?: boolean;
}
