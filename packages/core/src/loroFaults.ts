/**
 * How often Loro's WebAssembly itself has failed in this process. Every document shares that one instance, so after
 * repeated failures an error says nothing about the document at hand. Whoever catches an error of Loro's reports it
 * here, and asks `loroIsWorn` before drawing a conclusion from it.
 */
let faults = 0

/** Ordinary use meets none. */
export const LORO_FAULT_LIMIT = 50

export function noteLoroError(err: unknown): void {
  // By name: core has no type for WebAssembly.RuntimeError, as it is built without the DOM's.
  if (err instanceof Error && err.name === 'RuntimeError') faults++
}

export const loroIsWorn = (): boolean => faults >= LORO_FAULT_LIMIT

/** For tests, which share a process. */
export function resetLoroFaults(): void {
  faults = 0
}
