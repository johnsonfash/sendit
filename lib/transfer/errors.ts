export type TransferErrorCode =
  | 'changed'
  | 'unreadable'
  | 'storage'
  | 'aborted'
  | 'timeout'
  | 'protocol'
  | 'sink';

const MESSAGES: Record<TransferErrorCode, string> = {
  changed: 'A file changed on disk while sending.',
  unreadable: 'A file could not be read. It may have been moved or deleted.',
  storage: 'Not enough space to receive these files.',
  aborted: 'Transfer cancelled.',
  timeout: 'The other device stopped responding.',
  protocol: 'The other device sent something unexpected.',
  sink: 'Could not write the received files to disk.',
};

export class TransferError extends Error {
  constructor(
    readonly code: TransferErrorCode,
    message?: string,
  ) {
    super(message || MESSAGES[code]);
    this.name = 'TransferError';
  }
}

export function friendlyMessage(code: string, fallback: string): string {
  return MESSAGES[code as TransferErrorCode] ?? fallback;
}
