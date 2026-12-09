export class AuditAlreadyLockedError extends Error {
  constructor(public readonly auditId: string) {
    super(`audit ${auditId} is already LOCKED`);
    this.name = "AuditAlreadyLockedError";
  }
}
export class AuditBlockedError extends Error {
  constructor(public readonly auditId: string, public readonly unresolvedLines: number) {
    super(`audit ${auditId} is blocked by ${unresolvedLines} quarantined POS line(s)`);
    this.name = "AuditBlockedError";
  }
}
export class StaleAuditError extends Error {
  constructor(public readonly auditId: string) {
    super(`audit ${auditId} is stale: ledger or counts changed since the draft; re-create the draft`);
    this.name = "StaleAuditError";
  }
}
export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found for this location`);
    this.name = "NotFoundError";
  }
}
export class InvalidAuditWindowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidAuditWindowError";
  }
}
