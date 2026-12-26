import type { StorageInfo, User } from './types.ts';

export const dayMs = 86_400_000;
const chinaOffset = 8 * 3_600_000;
export const chinaDay = (ms: number) => new Date(ms + chinaOffset).toISOString().slice(0, 10);
export const monthWindow = (ms: number) => {
  const start = chinaDay(ms).slice(0, 7) + '-01';
  const date = new Date(`${start}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  return {
    start,
    renewsAt: new Date(+date - chinaOffset).toISOString(),
  };
};

/** WeChat Pay amounts use fen; 5 fen = ¥0.05. */
export const defaultFoodPerYuan = 20;

export interface BillingProduct {
  id: string;
  name: string;
  kind: 'plan' | 'recharge';
  priceFen: number;
  tokens: number;
  days?: number;
}

export const billingCampaignScopes = ['all', 'week', 'month'] as const;
export type BillingCampaignScope = (typeof billingCampaignScopes)[number];
export type BillingCampaignInput = {
  name: string;
  payPercent: number;
  startsAt: string;
  endsAt: string;
  scope: BillingCampaignScope;
};
export type BillingCampaign = BillingCampaignInput & { id: string; disabledAt?: string };

export type BillingDiscount = {
  kind: 'first' | 'campaign';
  name: string;
  payPercent: number;
  campaignId?: string;
};
export type BillingOffer = BillingProduct & { payableFen: number; discount?: BillingDiscount };

export interface BillingOrder {
  id: string;
  product: BillingProduct;
  status: 'pending' | 'paid' | 'closed';
  createdAt: string;
  expiresAt: string;
  paidAt?: string;
  transactionId?: string;
  codeUrl?: string;
  pricing?: { listPriceFen: number; discount: BillingDiscount };
  refund?: BillingRefund;
}

export interface TokenPlan {
  name: string;
  tokens: number | null;
  remaining: number | null;
  startsAt?: string;
  endsAt?: string;
}

export interface BillingOverview {
  foodPerYuan: number;
  priceRevision: number;
  wechatEnabled: boolean;
  products: BillingOffer[];
  current: TokenPlan;
  next: TokenPlan[];
  rechargeTokens: number;
  testTokens: number;
  firstPurchaseAvailable: boolean;
  firstOrder?: BillingOrder;
  /** Starting amount of the current plan and credit grants with a live balance. */
  activeFoodTotal?: number | null;
  remainingTokens: number | null;
  orders: BillingOrder[];
}

export const billingRefundModes = ['reclaim', 'keep'] as const;
export type BillingRefundMode = (typeof billingRefundModes)[number];
export interface BillingRefund {
  id: string;
  mode: BillingRefundMode;
  status: 'REQUESTED' | 'PROCESSING' | 'SUCCESS' | 'CLOSED' | 'ABNORMAL';
  amountFen: number;
  requestedAt: string;
  updatedAt: string;
  refundedAt?: string;
  reclaimedTokens?: number;
}

export type AdminBillingOrder = BillingOrder & {
  userId: string;
  userName?: string;
  userEmail?: string;
  refundAvailable?: boolean;
};

export interface PersonalSpace {
  user: User;
  storage: StorageInfo;
}

export interface TokenDay {
  day: string;
  tokens: number;
  measured: number;
  requests: number;
}

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface AccountUsage {
  deductedFood?: number;
  today: string;
  days: TokenDay[];
  tokensBeforeWindow: number;
  totalTokens: number;
  requests: number;
  measured: number;
  peakTokens: number;
  longestStreak: number;
  currentStreak: number;
  fast: { count: number; samples: number };
  reasoning?: { level: Exclude<ReasoningEffort, 'none'>; count: number; samples: number };
}

export interface DeviceActivity {
  longestRunMs: number | null;
  exploredSkills: number;
  skillUses: number;
  plugins: { id: string; name: string; count: number }[];
}
