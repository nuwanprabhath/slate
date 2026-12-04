import tls from 'node:tls'
import { log, type ScopedLog } from './log/logger'

/** The hybrid group the default client offers first; the transport probe (PQ-C4) reports against it. */
export const HYBRID_TLS_GROUP = 'X25519MLKEM768'

/**
 * The groups main's TLS clients offer (Node's fetch for OneDrive, the transport probe): the hybrid first, then only
 * the classical curves NSA's December 2026 advisory (PP-26-4956) leaves unflagged, P-384 and P-521. X25519 and P-256
 * on their own are not offered, so a server that speaks nothing else fails the handshake rather than settling on
 * them. Microsoft's endpoints select secp384r1 when they do not offer the hybrid.
 */
export const TLS_GROUPS = `${HYBRID_TLS_GROUP}:secp384r1:secp521r1`

/**
 * Main's one place that touches the TLS groups (INV-PQ-7, T-PQ-C3-03). Sets TLS_GROUPS over Node's `'auto'`; any
 * other value found here was set by someone else, is put back and logged.
 */
export function applyTlsPolicy(to: Pick<ScopedLog, 'warn'> = log.scoped('app')): void {
  const found = tls.DEFAULT_ECDH_CURVE
  if (found === TLS_GROUPS) return
  tls.DEFAULT_ECDH_CURVE = TLS_GROUPS
  if (found !== 'auto') to.warn('transport.tls.policy-changed', { from: found, to: TLS_GROUPS })
}
