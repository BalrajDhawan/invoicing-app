export * from '@inv/core';
import { formatINR } from '@inv/shared';
export const formatINRSafe = (p: number) => formatINR(Number(p));
