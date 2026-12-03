import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  JWT_SECRET: z.string().min(32),
  ENCRYPTION_KEY: z.string().length(32),
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default("0.0.0.0"),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  // Origens permitidas em produção (lista separada por vírgulas). Se vazio, o CORS
  // fica bloqueado a cross-origin (adequado quando FE e API partilham origem/proxy).
  ALLOWED_ORIGINS: z.string().optional(),
  /**
   * Proxies em que confiamos para nos dizer o IP de origem, separados por
   * vírgula (IP ou CIDR — ex.: "127.0.0.1,10.0.0.0/8").
   *
   * Isto é uma fronteira de segurança, não uma afinação: `request.ip` alimenta
   * a allowlist de IP das chaves de API (plugins/apiKeyAuth.ts). Confiar em
   * qualquer proxy deixaria qualquer pessoa forjar o IP de origem com um
   * cabeçalho `X-Forwarded-For` e contornar a allowlist inteira.
   *
   * Vazio = não confiar em ninguém; `request.ip` passa a ser o IP do socket.
   * Em produção atrás de nginx, pôr aqui o IP do nginx.
   */
  TRUSTED_PROXIES: z.string().optional(),

  // Webphone (WebRTC) — URL pública da sinalização WS (nginx do host faz
  // proxy para o Asterisk, ver DEPLOY.md secção 8) e domínio SIP a usar no
  // REGISTER. Sem isto configurado, o endpoint de credenciais do webphone
  // não funciona (ver routes/tenant/extensions.ts).
  PUBLIC_WEBPHONE_WSS_URL: z.string().optional(),
  // Domínio dos endereços próprios dos clientes: <subdomínio>.<isto> (ex.:
  // "falai.ao" → credito.falai.ao). Vazio = funcionalidade desligada, o CRM só
  // responde pelos domínios gerais como antes. Ver services/tenantHost.ts.
  TENANT_BASE_DOMAIN: z.string().optional(),
  PUBLIC_WEBPHONE_SIP_DOMAIN: z.string().optional(),

  // true = STT/LLM/TTS em modo stub (sem chamar Deepgram/Claude/ElevenLabs),
  // mesmo com chaves configuradas. Para desenvolvimento. Só "true" liga.
  AI_STUB_MODE: z.string().optional().transform((v) => v === "true"),
  // Modelo da análise dos relatórios (melhoria 6); por omissão o mesmo das chamadas.
  AI_REPORT_MODEL: z.string().default("claude-sonnet-5"), // análise de relatórios e auditoria de chamadas com IA

  DEEPGRAM_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  ELEVENLABS_API_KEY: z.string().optional(),
  PROXYPAY_API_KEY: z.string().optional(),
  FUTURIX_SMS_API_KEY: z.string().optional(),
  FUTURIX_SMS_BASE_URL: z.string().optional(),
  FUTURIX_SMS_STUB_MODE: z.coerce.boolean().optional(),
  FUTURIX_SMS_WEBHOOK_SECRET: z.string().optional(),
  // SMTP da plataforma: avisos por email dos tickets novos (ExtensionGroup.ticketEmail).
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment variables:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;
export type Config = typeof config;
