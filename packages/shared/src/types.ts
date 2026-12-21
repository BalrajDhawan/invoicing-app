export type InvoiceStatus = 'issued' | 'sent' | 'partially_paid' | 'paid' | 'void';
export type PdfStatus = 'pending' | 'ready' | 'failed';

export interface InvoiceLineDto {
  position: number;
  description: string;
  hsn: string | null;
  quantity: number;
  unitPricePaise: number;
  gstRateBp: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
}

export interface InvoiceDto {
  id: string;
  number: string;
  status: InvoiceStatus;
  /** "overdue" is derived: due date passed and not fully paid. */
  overdue: boolean;
  issueDate: string;
  dueDate: string | null;
  supplyType: 'intra' | 'inter';
  customer: {
    id: string;
    name: string;
    phone: string | null;
    email: string | null;
    gstin: string | null;
    stateCode: string | null;
  };
  subtotalPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
  amountPaidPaise: number;
  amountDuePaise: number;
  notes: string | null;
  pdfStatus: PdfStatus;
  pdfReadyAt: string | null;
  publicUrl: string;
  createdAt: string;
  sentAt: string | null;
  paidAt: string | null;
  lines?: InvoiceLineDto[];
}

export interface PdfInvoiceData {
  number: string;
  issueDate: string;
  dueDate: string | null;
  supplyType: 'intra' | 'inter';
  business: { name: string; gstin: string | null; address: string | null; stateCode: string; phone: string | null };
  customer: { name: string; gstin: string | null; address: string | null; stateCode: string | null; phone: string | null };
  lines: InvoiceLineDto[];
  subtotalPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
  amountPaidPaise: number;
  notes: string | null;
  showBranding: boolean;
}
