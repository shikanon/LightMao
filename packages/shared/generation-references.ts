import { z } from 'zod';

export const maxAdditionalImageReferences = 3;
export const maxImageReferenceBytes = 8 * 1024 * 1024;
export const maxImageReferenceBatchBytes = 16 * 1024 * 1024;

export const additionalImageReferenceIds = z
  .array(z.uuid())
  .min(1)
  .max(maxAdditionalImageReferences)
  .refine((ids) => new Set(ids).size === ids.length, '附加参考图不能重复');
