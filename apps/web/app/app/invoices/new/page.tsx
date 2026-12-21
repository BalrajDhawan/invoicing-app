import { Suspense } from 'react';
import { CreateInvoiceForm } from './form';

export const metadata = { title: 'New invoice' };

export default function NewInvoicePage() {
  return (
    <Suspense>
      <CreateInvoiceForm />
    </Suspense>
  );
}
