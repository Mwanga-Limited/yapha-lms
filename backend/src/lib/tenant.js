import { z } from 'zod';
import { currentScope, withScope } from '../db.js';

/*
 * Per-organisation configuration. Same business rules for everyone; these values are what each
 * organisation may change. Defaults reproduce the original Phase 1 rules (70% pass mark, 3 attempts, 24h lock).
 */
/**
 * Yapha is the platform's brand: the platform's own pages and emails use it, and it is the starting branding of
 * every organisation. An organisation's own settings (logo, name, colours, header) replace it; anything an
 * organisation hasn't set falls back to Yapha's.
 */
export const PLATFORM_BRAND = Object.freeze({ name: 'Yapha', accentColor: '#FF950D', primaryColor: '#030027', header: 'light' });

/** Currencies Paystack accepts. */
export const CURRENCIES = ['NGN', 'GHS', 'ZAR', 'KES', 'USD'];
const hex = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour like #FF950D');
const domain = z.string().trim().toLowerCase().regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, 'Enter a domain like acme.com');

export const settingsSchema = z.object({
  branding: z.object({
    displayName: z.string().trim().max(80).default(''),          // shown instead of the organisation name when set
    logoFileId: z.string().uuid().nullable().default(null),
    accentColor: hex.default(PLATFORM_BRAND.accentColor),         // highlights, progress, main call to action
    primaryColor: hex.default(PLATFORM_BRAND.primaryColor),       // structure: header, headings, buttons (a dark colour)
    header: z.enum(['dark', 'light']).default(PLATFORM_BRAND.header),   // light suits logos with dark lettering
  }).prefault({}),
  quiz: z.object({
    passMark: z.number().int().min(1).max(100).default(70),      // QZ-01
    maxAttempts: z.number().int().min(1).max(20).default(3),     // QZ-01
    lockHours: z.number().int().min(1).max(720).default(24),     // QZ-02
  }).prefault({}),
  access: z.object({
    signup: z.enum(['open', 'invite']).default('open'),          // invite: only Admin invitations create accounts
    allowedDomains: z.array(domain).max(50).default([]),        // empty = any email domain
  }).prefault({}),
  auth: z.object({
    google: z.boolean().default(true),                           // Google sign-in (needs GOOGLE_CLIENT_ID on the server)
    studentMfa: z.boolean().default(false),                      // require two-step sign-in for students too
  }).prefault({}),
  payments: z.object({
    currency: z.enum(CURRENCIES).default('NGN'),                 // course prices are in this currency (Paystack)
  }).prefault({}),
  certificate: z.object({                                        // who signs certificates (copied onto each one when issued)
    facultyName: z.string().trim().max(80).default(''),
    facultyTitle: z.string().trim().max(60).default('Head of Faculty'),
    signatureFileId: z.string().uuid().nullable().default(null), // an uploaded signature image (private file)
  }).prefault({}),
});

export const defaultSettings = () => settingsSchema.parse({});
export const settingsOf = (tenant) => settingsSchema.parse(tenant?.settings ?? {});
export const tenantName = (tenant) => settingsOf(tenant).branding.displayName || tenant?.name || PLATFORM_BRAND.name;

/** The current request's organisation (set by the tenant router). */
export const currentTenant = () => currentScope()?.tenant ?? null;

/** API path prefix for the current organisation, used to build file and certificate URLs. */
export const apiBase = (tenant = currentTenant()) => (tenant ? `/api/${tenant.slug}` : '/api/platform');

/** Settings that the organisation's public pages need (no secrets). */
export function publicTenant(tenant) {
  const s = settingsOf(tenant);
  return {
    id: tenant.id, slug: tenant.slug, name: tenantName(tenant), legalName: tenant.name, status: tenant.status,
    branding: { accentColor: s.branding.accentColor, primaryColor: s.branding.primaryColor, header: s.branding.header, logoUrl: s.branding.logoFileId ? `${apiBase(tenant)}/files/${s.branding.logoFileId}` : null },
    quiz: s.quiz,
    access: { signup: s.access.signup, allowedDomains: s.access.allowedDomains },
    auth: s.auth,
    payments: { currency: s.payments.currency },
  };
}

export const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;
// Organisation sites live at /<web address>, so these words are kept for the app's own pages and files.
// Keep in sync with RESERVED_PATHS in frontend/src/api.ts.
export const RESERVED_SLUGS = new Set([
  'api', 'internal', 'platform', 'register', 't', 'admin', 'www', 'static', 'assets', 'app', 'src', 'public',
  'organisation', 'organisations', 'login', 'signup', 'sign-up', 'help', 'support', 'about', 'docs', 'status', 'health',
]);

/** Look a tenant up by slug (a platform-level read, done before the tenant scope opens). */
export async function findTenantBySlug(slug) {
  if (!SLUG_RE.test(slug)) return null;
  return withScope({ bypass: true }, async () => {
    const { rows } = await currentScope().client.query(`SELECT * FROM tenants WHERE slug = $1`, [slug]);
    return rows[0] ?? null;
  });
}

/** Is this email allowed to join the organisation? */
export function emailAllowed(tenant, email) {
  const { allowedDomains } = settingsOf(tenant).access;
  if (!allowedDomains.length) return true;
  const d = String(email).split('@')[1]?.toLowerCase() ?? '';
  return allowedDomains.some((a) => d === a || d.endsWith(`.${a}`));
}
