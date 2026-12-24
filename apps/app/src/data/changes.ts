/**
 * A page that changes appointments says so here, and the pages that show them reload: the agenda
 * after a new booking, an appointment page after its time changed on the page above it.
 */
import { effect, signal, untracked } from "nsh";

const appointmentsVersion = signal(0);

export function appointmentsChanged() {
  appointmentsVersion.set(appointmentsVersion() + 1);
}

/** Runs `reload` after each change of appointments made elsewhere in the app (not at first). */
export function onAppointmentsChanged(reload: () => unknown) {
  const start = untracked(appointmentsVersion);
  effect(() => {
    if (appointmentsVersion() !== start) untracked(() => void reload());
  });
}
