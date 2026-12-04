import type { Frame, Page, Request, Response } from 'playwright';
import type { ProviderConfig } from '../providers/types.js';
import { hasPercambResultsEvidence, isPercambResultsRoute } from './login-detector.js';
import type { RawPageSnapshot } from './types.js';

export interface PercambLoginDiagnostic {
  contexto_nuevo: boolean;
  envio_unico: boolean;
  respuesta_correlacionada: boolean;
  resultados_confirmados: boolean;
  sin_fallback: boolean;
  veredicto: 'compatible_con_aceptacion' | 'rechazo' | 'desafio' | 'inconcluso';
}

export type PercambDiagnosticReceiver = (result: Readonly<PercambLoginDiagnostic>) => void | Promise<void>;
export type PercambDiagnosticOutcome = 'authenticated' | 'rejected' | 'timeout' | 'incomplete';

export function createPercambDiagnosticInbox() {
  let pending: Readonly<PercambLoginDiagnostic> | undefined;
  return {
    receive: (result: Readonly<PercambLoginDiagnostic>) => { pending = result; },
    take: () => {
      const result = pending;
      pending = undefined;
      return result;
    },
  };
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);
const accepted = (status: number) => status >= 200 && status < 300;

type Navigation = { request: Request; status: number; root: boolean };
type MainFrameEvidence = { password: boolean; rejected: boolean; protectedResults: boolean };
type SnapshotStamp = { revision: number; main: MainFrameEvidence | undefined };

/** Passive, single-attempt diagnostic. Browser objects never leave this observer. */
export class PercambLoginObservation {
  private readonly frame: Frame;
  private readonly stamps = new WeakMap<RawPageSnapshot, SnapshotStamp>();
  private revision = 0;
  private readyRevision: number | undefined;
  private armed = false;
  private ambiguous = false;
  private priorSession = false;
  private unauthenticatedStart = false;
  private submissions = 0;
  private clicked = false;
  private current: Navigation | undefined;
  private rootResponse = false;
  private commitRevision: number | undefined;
  private protectedCommit = false;
  private confirmedRevision: number | undefined;
  private finalClean = false;
  private rejected = false;
  private challenge = false;
  private fallback = false;

  constructor(private readonly page: Page, private readonly provider: ProviderConfig, private readonly allowed: (url: string) => boolean) {
    this.frame = page.mainFrame();
  }

  private guard(action: () => void): void {
    try { action(); } catch { this.ambiguous = true; }
  }

  private challengeVisible(snap: RawPageSnapshot): boolean {
    return snap.captcha || snap.modal || snap.otp && (snap.explicitOtp === true || !hasPercambResultsEvidence(snap, this.provider));
  }

  snapshotRevision(): number { return this.revision; }

  mainFrameEvidence(snap: RawPageSnapshot): MainFrameEvidence | undefined {
    let evidence: MainFrameEvidence | undefined;
    this.guard(() => {
      evidence = { password: snap.hasPasswordField, rejected: !!snap.loginRejected,
        protectedResults: hasPercambResultsEvidence(snap, this.provider) };
    });
    return evidence;
  }

  stamp(page: Page, snap: RawPageSnapshot, revision: number, main: MainFrameEvidence | undefined): void {
    this.guard(() => {
      this.challenge ||= this.challengeVisible(snap);
      if (page !== this.page || revision !== this.revision) return;
      this.stamps.set(snap, { revision, main });
      if (this.commitRevision === revision && this.current?.root && this.rootResponse) {
        this.rejected ||= main?.rejected === true;
      }
    });
  }

  beforeSubmit(snap: RawPageSnapshot | null, authenticated: boolean): void {
    this.priorSession ||= authenticated;
    this.readyRevision = undefined;
    this.guard(() => {
      if (!snap) return;
      const stamp = this.stamps.get(snap);
      if (stamp?.main?.password && !authenticated && !this.challenge && !snap.loginRejected && !snap.termsRequired &&
          this.provider.loginPathPattern.test(new URL(snap.url).pathname)) {
        this.readyRevision = stamp.revision;
        this.unauthenticatedStart = true;
      }
    });
  }

  arm(frame: Frame): void {
    if (this.armed || frame !== this.frame || this.priorSession || this.readyRevision !== this.revision) {
      this.ambiguous = true;
      return;
    }
    this.armed = true;
  }

  submission(submitted: boolean): void { this.clicked = submitted; }
  handoff(): void { this.fallback = true; }

  private matchesAction(request: Request): boolean {
    const url = new URL(request.url());
    return request.method() === 'POST' && url.pathname === this.provider.loginForm?.selectors?.actionPath &&
      url.origin === new URL(this.frame.url()).origin && this.allowed(url.href);
  }

  readonly request = (request: Request): void => this.guard(() => {
    const navigation = request.isNavigationRequest();
    if (!navigation && request.method() !== 'POST') return;
    if (request.frame() !== this.frame) return;
    const previous = request.redirectedFrom();
    const expected = !previous && this.matchesAction(request);
    if (!this.armed) {
      if (navigation || expected) this.ambiguous = true;
      return;
    }
    if (expected) {
      this.submissions = Math.min(2, this.submissions + 1);
      if (!navigation || this.current || this.submissions !== 1) this.ambiguous = true;
      if (!this.ambiguous) this.current = { request, status: 0, root: true };
      return;
    }
    if (!navigation) return;
    if (!previous || previous !== this.current?.request || !REDIRECT.has(this.current.status) ||
        this.commitRevision !== undefined || request.method() !== 'GET' || !this.allowed(request.url())) {
      this.ambiguous = true;
      return;
    }
    this.current = { request, status: 0, root: false };
  });

  readonly response = (response: Response): void => this.guard(() => {
    if (!this.current || response.request() !== this.current.request) return;
    if (this.current.status) { this.ambiguous = true; return; }
    this.current.status = response.status();
    if (this.current.root) this.rootResponse = true;
  });

  readonly failed = (request: Request): void => {
    if (request === this.current?.request) this.ambiguous = true;
  };

  readonly navigated = (frame: Frame): void => this.guard(() => {
    if (frame !== this.frame) return;
    this.revision++;
    if (!this.armed) return;
    const current = this.current;
    if (this.commitRevision !== undefined || !current?.status || REDIRECT.has(current.status) || current.request.url() !== frame.url()) {
      this.ambiguous = true;
      return;
    }
    this.commitRevision = this.revision;
    this.protectedCommit = accepted(current.status) && isPercambResultsRoute(frame.url(), this.provider);
  });

  confirm(snap: RawPageSnapshot, authenticated: boolean): void {
    this.guard(() => {
      const stamp = this.stamps.get(snap);
      if (!authenticated || stamp?.revision !== this.revision || !stamp.main?.protectedResults) return;
      this.confirmedRevision = this.revision;
      this.finalClean = !snap.hasPasswordField && !snap.loginRejected && !snap.termsRequired && !this.challengeVisible(snap);
    });
  }

  finish(outcome: PercambDiagnosticOutcome): PercambLoginDiagnostic {
    const unique = this.clicked && this.submissions === 1;
    const correlated = unique && !this.ambiguous && this.rootResponse && this.commitRevision !== undefined;
    const confirmed = this.confirmedRevision === this.revision;
    const compatible = outcome === 'authenticated' && correlated && confirmed && this.finalClean &&
      this.protectedCommit && this.commitRevision === this.confirmedRevision && !this.priorSession &&
      !this.fallback && !this.challenge && !this.rejected;
    this.current = undefined;
    return {
      contexto_nuevo: this.unauthenticatedStart && !this.priorSession,
      envio_unico: unique,
      respuesta_correlacionada: correlated,
      resultados_confirmados: confirmed,
      sin_fallback: !this.fallback,
      veredicto: compatible ? 'compatible_con_aceptacion' :
        outcome === 'rejected' && correlated && this.rejected && !this.challenge && !this.fallback ? 'rechazo' :
          (outcome === 'authenticated' || outcome === 'timeout') && this.challenge ? 'desafio' : 'inconcluso',
    };
  }
}
