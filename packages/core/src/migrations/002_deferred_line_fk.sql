-- Lines are inserted before the invoice row inside the create transaction, so the gapless counter
-- lock is taken as late as possible (shorter critical section per business). The FK is checked at COMMIT.
ALTER TABLE invoice_lines ALTER CONSTRAINT invoice_lines_invoice_id_fkey DEFERRABLE INITIALLY DEFERRED;
