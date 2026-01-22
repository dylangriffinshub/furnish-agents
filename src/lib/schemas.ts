import { z } from 'zod';

/**
 * Canonical product schema. Every ingestion extraction and structured LLM
 * output is validated against this. Dimensions are normalized to cm with the
 * original unit retained.
 */
export const CategoryEnum = z.enum([
  'sofa',
  'chair',
  'table',
  'lighting',
  'rug',
  'decor',
  'storage',
  'bed',
]);
export type Category = z.infer<typeof CategoryEnum>;

export const StockStatusEnum = z.enum([
  'in_stock',
  'out_of_stock',
  'made_to_order',
  'unknown',
]);

export const CanonicalProductSchema = z.object({
  name: z.string().min(1),
  brand: z.string().nullable().optional(),
  category: CategoryEnum,
  width_cm: z.number().positive().nullable().optional(),
  depth_cm: z.number().positive().nullable().optional(),
  height_cm: z.number().positive().nullable().optional(),
  original_unit: z.string().nullable().optional(),
  materials: z.array(z.string()).default([]),
  finishes: z.array(z.string()).default([]),
  price: z.number().nonnegative(),
  currency: z.string().length(3).default('USD'),
  lead_time_days: z.number().int().nonnegative().nullable().optional(),
  stock_status: StockStatusEnum.default('unknown'),
  images: z.array(z.string()).default([]),
  style_descriptor: z.string().nullable().optional(),
});
export type CanonicalProduct = z.infer<typeof CanonicalProductSchema>;

/** Per-field confidence, 0..1. Missing field => 0. */
export const ConfidenceSchema = z.record(z.string(), z.number().min(0).max(1));
export type Confidence = z.infer<typeof ConfidenceSchema>;

// --- Design proposal ---------------------------------------------------------
export const HardConstraintsSchema = z.object({
  room_width_cm: z.number().positive(),
  room_depth_cm: z.number().positive(),
  budget_total: z.number().positive(),
  max_lead_time_days: z.number().int().positive().nullable().optional(),
  exclude_materials: z.array(z.string()).default([]),
});
export type HardConstraints = z.infer<typeof HardConstraintsSchema>;

export const DesignRequestSchema = z.object({
  room_type: z.string().min(1),
  style_preferences: z.string().default(''),
  constraints: HardConstraintsSchema,
});
export type DesignRequest = z.infer<typeof DesignRequestSchema>;

export const DesignItemSchema = z.object({
  slot: z.string(),
  product_id: z.number().int(),
  name: z.string(),
  category: CategoryEnum,
  price: z.number(),
  why: z.string(),
  alternatives: z
    .array(
      z.object({
        product_id: z.number().int(),
        name: z.string(),
        price: z.number(),
      }),
    )
    .default([]),
});

export const DesignProposalSchema = z.object({
  items: z.array(DesignItemSchema),
  total_price: z.number(),
  rationale: z.string(),
});
export type DesignProposal = z.infer<typeof DesignProposalSchema>;
