// The sign-in page tells the user why it is here, but only if the user did not ask for it.
let signedOutElsewhere = false;

/** The app calls this while an account is open. */
export function accountIsOpen() {
  signedOutElsewhere = true;
}

/** Runs a sign-out or a deletion that the user asked for. */
export async function leave(action: () => Promise<unknown>) {
  signedOutElsewhere = false;
  try {
    await action();
  } catch (error) {
    signedOutElsewhere = true;
    throw error;
  }
}

export function wasSignedOutElsewhere() {
  return signedOutElsewhere;
}
