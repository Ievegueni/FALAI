-- Aviso por email dos tickets novos, por grupo. Aditiva: null para todos (sem aviso).
ALTER TABLE "ExtensionGroup" ADD COLUMN "ticketEmail" TEXT;
