/** The businesses served by this one server. Each lives in businesses/<id>/ (also a CHECK in migration 007). */
export const BUSINESS_IDS = ['wood', 'printing'] as const;
export type BusinessId = (typeof BUSINESS_IDS)[number];

export const toBusinessId = (value: unknown): BusinessId | null => BUSINESS_IDS.find((b) => b === value) ?? null;
