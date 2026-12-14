export const EMBEDDING_DIMENSIONS = 1024;
export const POLICY_SIMILARITY_THRESHOLD = 0.35;

const SYNONYM_GROUPS: Record<string, string[]> = {
  discount: ["discount", "rebate", "markdown", "off", "percent", "pricing", "tier", "new", "customer"],
  returns: ["return", "returns", "refund", "opened", "damaged", "exchange", "restocking", "days"],
  credit: ["credit", "net", "invoice", "payment", "terms", "overdue", "late", "limit"],
  cold: ["cold", "vaccine", "vaccines", "refrigerated", "chilled", "insulated", "cooler", "storage", "temperature"],
  grains: ["rice", "basmati", "flour", "wheat", "grain", "staple", "pantry"],
  oils: ["oil", "cooking", "frying", "kitchen", "liter"],
  tea: ["tea", "beverage", "drink", "black", "green", "leaf"],
};

function fnv1a(str: string): number {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Deterministic 1024-dim normalized embedding for unit tests and offline CI evals.
 */
export function deterministicEmbed(text: string): number[] {
  const vec = new Float64Array(EMBEDDING_DIMENSIONS);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  for (const token of tokens) {
    const idx = fnv1a(`tok:${token}`) % EMBEDDING_DIMENSIONS;
    vec[idx] += 2.0;

    for (const [concept, words] of Object.entries(SYNONYM_GROUPS)) {
      if (words.includes(token)) {
        const cIdx = fnv1a(`concept:${concept}`) % EMBEDDING_DIMENSIONS;
        vec[cIdx] += 3.0;
      }
    }

    if (token.length >= 3) {
      for (let i = 0; i <= token.length - 3; i++) {
        const tri = token.slice(i, i + 3);
        const tIdx = fnv1a(`tri:${tri}`) % EMBEDDING_DIMENSIONS;
        vec[tIdx] += 0.5;
      }
    }
  }

  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    norm += vec[i] * vec[i];
  }
  const mag = Math.sqrt(norm) || 1;
  const out = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    out[i] = Number((vec[i] / mag).toFixed(6));
  }
  return out;
}

export async function embedText(
  ai: Ai | undefined,
  text: string
): Promise<number[]> {
  if (!ai) {
    return deterministicEmbed(text);
  }

  const result = (await ai.run("@cf/baai/bge-m3", {
    text: [text],
  })) as { data?: number[][] };

  const vector = result.data?.[0];
  if (!vector || vector.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dim embedding from bge-m3, got ${vector?.length ?? 0}.`
    );
  }
  return vector;
}

export function formatVectorLiteral(vec: number[]): string {
  if (vec.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Vector length mismatch: expected ${EMBEDDING_DIMENSIONS}, got ${vec.length}.`
    );
  }
  return `[${vec.join(",")}]`;
}
