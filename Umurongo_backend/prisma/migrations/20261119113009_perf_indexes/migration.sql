-- CreateIndex
CREATE INDEX "Ticket_staffId_status_idx" ON "Ticket"("staffId", "status");

-- CreateIndex
CREATE INDEX "Ticket_hospitalId_status_idx" ON "Ticket"("hospitalId", "status");
