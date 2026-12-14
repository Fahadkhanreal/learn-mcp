import { DurableObject } from "cloudflare:workers";

export interface DraftItem {
  productId: string;
  quantity: number;
}

export interface DraftOrder {
  customerId: string | null;
  items: DraftItem[];
  updatedAt: string;
}

interface RateLimitState {
  windowStartMs: number;
  count: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetInSeconds: number;
}

const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = 60 * 1000;
const DEFAULT_LIMIT_PER_MINUTE = 20;

export class UserState extends DurableObject {
  async checkAndIncrementRateLimit(
    limit = DEFAULT_LIMIT_PER_MINUTE
  ): Promise<RateLimitResult> {
    const now = Date.now();
    const stored = await this.ctx.storage.get<RateLimitState>("rateLimit");

    let state: RateLimitState;
    if (!stored || now - stored.windowStartMs >= WINDOW_MS) {
      state = { windowStartMs: now, count: 0 };
    } else {
      state = stored;
    }

    const resetInSeconds = Math.max(
      1,
      Math.ceil((state.windowStartMs + WINDOW_MS - now) / 1000)
    );

    if (state.count >= limit) {
      return {
        allowed: false,
        limit,
        remaining: 0,
        resetInSeconds,
      };
    }

    state.count += 1;
    await this.ctx.storage.put("rateLimit", state);

    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - state.count),
      resetInSeconds,
    };
  }

  async addToDraft(input: {
    customerId?: string;
    productId: string;
    quantity: number;
  }): Promise<DraftOrder> {
    const existing = (await this.ctx.storage.get<DraftOrder>("draft")) ?? {
      customerId: null,
      items: [],
      updatedAt: new Date().toISOString(),
    };

    const customerId = input.customerId ?? existing.customerId;
    const items = [...existing.items];
    const match = items.find((i) => i.productId === input.productId);
    if (match) {
      match.quantity += input.quantity;
    } else {
      items.push({ productId: input.productId, quantity: input.quantity });
    }

    const updated: DraftOrder = {
      customerId,
      items,
      updatedAt: new Date().toISOString(),
    };

    await this.ctx.storage.put("draft", updated);
    await this.ctx.storage.setAlarm(Date.now() + DRAFT_TTL_MS);
    return updated;
  }

  async viewDraft(): Promise<DraftOrder | null> {
    return (await this.ctx.storage.get<DraftOrder>("draft")) ?? null;
  }

  async clearDraft(): Promise<void> {
    await this.ctx.storage.delete("draft");
    await this.ctx.storage.deleteAlarm();
  }

  async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<DraftOrder>("draft");
    if (!draft) return;

    const ageMs = Date.now() - Date.parse(draft.updatedAt);
    if (ageMs >= DRAFT_TTL_MS) {
      await this.ctx.storage.delete("draft");
    }
  }
}
