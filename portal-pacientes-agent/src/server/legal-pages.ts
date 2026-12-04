import path from 'node:path';
import type { Express, Response } from 'express';
import { AGENT_ROOT } from '../config.js';

/**
 * Páginas públicas de Política de Privacidad y Términos y Condiciones.
 *
 * Mientras sean borradores sin aprobación legal ni datos institucionales completos, se sirven solo fuera de
 * producción (NODE_ENV !== 'production'). En producción responden 404 y el Portal no muestra los enlaces.
 * No requieren sesión: no pasan por /api ni por /remote, que son las únicas rutas privadas.
 */
const DIR = path.join(AGENT_ROOT, 'src/server/legal');
export const LEGAL_PAGES = ['privacidad', 'terminos'] as const;
export const legalPagesEnabled = (env: Record<string, string | undefined> = process.env) => env.NODE_ENV !== 'production';

function secure(res: Response): void {
  // Sin scripts, sin recursos de terceros y sin indexación mientras sean borradores.
  res.set({
    'cache-control': 'no-cache',
    'content-security-policy': "default-src 'none'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-robots-tag': 'noindex, nofollow',
  });
}

export function installLegalPages(app: Express, enabled = legalPagesEnabled()): void {
  for (const page of LEGAL_PAGES) {
    app.get('/' + page, (_req, res) => {
      if (!enabled) return void res.status(404).type('text/plain').send('Not found');
      secure(res);
      res.type('html').sendFile(path.join(DIR, page + '.html'), error => { if (error && !res.headersSent) res.status(404).end(); });
    });
  }
  app.get('/legal-assets/legal.css', (_req, res) => {
    if (!enabled) return void res.status(404).type('text/plain').send('Not found');
    secure(res);
    res.type('css').sendFile(path.join(DIR, 'legal.css'), error => { if (error && !res.headersSent) res.status(404).end(); });
  });
}
