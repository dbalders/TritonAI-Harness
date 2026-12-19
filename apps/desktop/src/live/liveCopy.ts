import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import type { LiveCopy } from "./liveSession.ts";

/**
 * The sentences Live hands to its bar, resolved in the app's language when they are needed.
 * App and control names come from the screen and are passed through as they are.
 */
export const liveCopy: LiveCopy = {
  notFound: (app) => m(msg("I can't find that in {app}."), { app }),
  noControls: (app) => m(msg("I can't read any controls in {app}."), { app }),
  notVisible: (name) =>
    m(msg("{name} isn't in view right now. Scroll to it and ask again."), { name }),
  windowGone: (app) => m(msg("The {app} window is no longer open."), { app }),
  windowChanged: () => m(msg("The window moved. Ask again.")),
  cannotRead: (app) => m(msg("I couldn't read the {app} window. Try again."), { app }),
  noTarget: () =>
    m(msg("I couldn't tell which window you were using. Click it, then turn Live on again.")),
  notAvailable: () => m(msg("Live isn't available right now.")),
  replaced: () => m(msg("A newer request replaced this one.")),
  noSuchChoice: () => m(msg("That number isn't on screen anymore.")),
  badCommand: () => m(msg("Say what you're looking for in a few words.")),
  unnamedApp: () => m(msg("this app")),
  taskDone: () => m(msg("Done.")),
  taskStuck: () => m(msg("I couldn't finish that.")),
  tooManySteps: (steps) =>
    m(msg("I stopped after {steps} steps. Tell me what to do next."), { steps: String(steps) }),
  tookTooLong: () => m(msg("I stopped because that was taking too long.")),
  noEffect: () => m(msg("I tried that twice and nothing changed, so I stopped.")),
  wontRun: () => m(msg("I don't type commands or addresses that run code, so I stopped.")),
  cannotContinue: () => m(msg("I couldn't work out the next step.")),
  notAllowed: () => m(msg("Stopped. I didn't do that.")),
  wontTouchSecret: () => m(msg("I don't type into password fields or press them.")),
  humanCheck: () =>
    m(msg("That's a check that a person is here, so I've stopped. You'll need to do it.")),
  blockedApp: (app) => m(msg("I don't act in {app}. I can still point things out there."), { app }),
  otherAppInFront: (app) =>
    m(msg("{app} came to the front, so I stopped. Turn Live on there to go on."), { app }),
  blockedOpen: () => m(msg("I don't open terminals, password managers or this app itself.")),
  confirmPress: (name, app) => m(msg('Press "{name}" in {app}?'), { name, app }),
  confirmSubmit: (text, name) =>
    m(msg('Type "{text}" into "{name}" and press Enter?'), { text, name }),
  // The key's own name is the same in every language Live writes in.
  confirmKey: (key, app) =>
    m(msg("Press {key} in {app}?"), { key: key.charAt(0).toUpperCase() + key.slice(1), app }),
};
