/**
 * What a browser may do with a response of ours. The admin UI holds the
 * operator's token, so nothing but its own files may run in or around it.
 */
import { secureHeaders } from 'hono/secure-headers'

export const securityHeaders = secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'"],
    // Recharts, Radix and sonner set style attributes and add style elements.
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:', 'blob:'],
    fontSrc: ["'self'", 'data:'],
    connectSrc: ["'self'"],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"]
  },
  referrerPolicy: 'no-referrer',
  xContentTypeOptions: 'nosniff',
  // For browsers that do not know frame-ancestors.
  xFrameOptions: 'DENY',
  // On by default in Hono. HSTS is the one that matters: it would pin the
  // operator's whole host, other ports and subdomains included, to HTTPS.
  strictTransportSecurity: false,
  crossOriginResourcePolicy: false,
  crossOriginOpenerPolicy: false,
  originAgentCluster: false,
  xDnsPrefetchControl: false,
  xDownloadOptions: false,
  xPermittedCrossDomainPolicies: false,
  xXssProtection: false
})
