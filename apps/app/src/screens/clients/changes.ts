/** Bumped when a client was added, changed or deleted elsewhere, so the directory loads again. */
import { signal } from "nsh";

export const clientsChanged = signal(0);
export const markClientsChanged = () => clientsChanged.update((n) => n + 1);
