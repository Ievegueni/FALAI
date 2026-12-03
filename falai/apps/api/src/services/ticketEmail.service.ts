import { Queue, Worker, type Job } from "bullmq";
import type { FastifyBaseLogger } from "fastify";
import nodemailer from "nodemailer";
import { prisma } from "@falai/db";
import { config } from "../config.js";

/**
 * Aviso por email de cada ticket novo, para o destino do grupo responsável
 * (ExtensionGroup.ticketEmail — vários separados por vírgula). Típico: o agente
 * abre o ticket a meio da chamada e a equipa de 2º nível recebe-o logo.
 *
 * Vai por fila (com novas tentativas): o ticket grava-se sempre, mesmo com o
 * servidor de email em baixo. Envia pelo SMTP da plataforma (SMTP_* no .env).
 * ponytail: o Worker corre dentro da API, como o do helpdesk.
 */

const QUEUE = "ticket-email";
type JobData = { tenantId: string; ticketId: string };

let queue: Queue<JobData> | null = null;
const getQueue = () => (queue ??= new Queue<JobData>(QUEUE, { connection: { url: config.REDIS_URL } }));

export const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** "a@x.ao, b@x.ao" → endereços válidos. */
export function parseRecipients(v: string | null | undefined): string[] {
  return (v ?? "")
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter((s) => EMAIL.test(s));
}

/** Chamado depois de criar o ticket. Nunca lança. */
export async function enqueueTicketEmail(tenantId: string, ticketId: string, log?: FastifyBaseLogger): Promise<void> {
  try {
    await getQueue().add("send", { tenantId, ticketId }, {
      jobId: `ticket-email-${ticketId}`,
      attempts: 6,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: true,
      removeOnFail: 200,
    });
  } catch (err) {
    log?.warn({ err, ticketId }, "ticket_email.enqueue_failed");
  }
}

async function sendTicketEmail({ tenantId, ticketId }: JobData, log: FastifyBaseLogger): Promise<void> {
  const t = await prisma.ticket.findFirst({
    where: { id: ticketId, tenantId },
    select: {
      number: true,
      subject: true,
      description: true,
      priority: true,
      createdAt: true,
      createdById: true,
      group: { select: { name: true, ticketEmail: true } },
      category: { select: { name: true } },
      contact: { select: { name: true, phone: true, email: true, attributes: true } },
      tenant: { select: { name: true } },
      calls: { select: { fromNumber: true, toNumber: true }, take: 1 },
    },
  });
  const to = parseRecipients(t?.group?.ticketEmail);
  if (!t || to.length === 0) return;
  if (!config.SMTP_HOST || !config.SMTP_FROM) {
    log.warn({ ticketId }, "ticket_email.smtp_not_configured");
    return;
  }
  const createdBy = t.createdById ? await prisma.tenantUser.findUnique({ where: { id: t.createdById }, select: { name: true } }) : null;

  // Dados da ficha do cliente (Contact.attributes), como chave: valor.
  const attrs = Object.entries((t.contact?.attributes ?? {}) as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `  ${k}: ${String(v)}`);
  const call = t.calls[0];
  const text = [
    `Novo ticket #${t.number} — ${t.subject}`,
    "",
    `Grupo: ${t.group!.name}`,
    `Prioridade: ${t.priority}`,
    ...(t.category ? [`Categoria: ${t.category.name}`] : []),
    `Criado em: ${t.createdAt.toLocaleString("pt-PT", { timeZone: "Africa/Luanda" })}${createdBy ? ` por ${createdBy.name}` : ""}`,
    ...(call ? [`Chamada: ${call.fromNumber ?? "—"} → ${call.toNumber}`] : []),
    "",
    ...(t.contact
      ? ["Cliente:", `  Nome: ${t.contact.name ?? "—"}`, `  Telefone: ${t.contact.phone ?? "—"}`, ...(t.contact.email ? [`  Email: ${t.contact.email}`] : []), ...attrs, ""]
      : []),
    ...(t.description ? ["Descrição:", t.description] : []),
  ].join("\n");

  const transport = nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_PORT === 465,
    ...(config.SMTP_USER && { auth: { user: config.SMTP_USER, pass: config.SMTP_PASS ?? "" } }),
  });
  await transport.sendMail({
    from: config.SMTP_FROM,
    to,
    subject: `[${t.tenant.name}] Ticket #${t.number}: ${t.subject}`,
    text,
  });
}

export function startTicketEmail(log: FastifyBaseLogger): () => Promise<void> {
  const worker = new Worker<JobData>(QUEUE, (job: Job<JobData>) => sendTicketEmail(job.data, log), {
    connection: { url: config.REDIS_URL },
    concurrency: 2,
  });
  worker.on("failed", (job, err) => log.warn({ err, data: job?.data, attempts: job?.attemptsMade }, "ticket_email.failed"));
  return async () => {
    await worker.close();
    await queue?.close();
  };
}
