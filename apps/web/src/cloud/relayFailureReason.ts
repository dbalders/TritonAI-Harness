import { TRITONAI_CONNECT_NAME } from "@t3tools/contracts";
import { ManagedRelay, relayRequestFailureDetail } from "@t3tools/client-runtime/relay";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

const isRequestFailed = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);
const isRequestTimeout = Schema.is(ManagedRelay.ManagedRelayRequestTimeoutError);

/** One short line for an error toast saying why a T3 Connect request failed. */
export function relayFailureReason(cause: unknown): string | null {
  for (let current = cause, depth = 0; current instanceof Error && depth < 4; depth += 1) {
    if (isRequestTimeout(current))
      return m(msg("{connect} timed out. Try again.", { connect: TRITONAI_CONNECT_NAME }));
    if (isRequestFailed(current)) {
      if (current.transportFailed)
        return m(
          msg("Could not reach {connect}. Check your network.", { connect: TRITONAI_CONNECT_NAME }),
        );
      if (current.relayError) {
        return current.relayError._tag === "RelayInternalError"
          ? m(msg("{connect} is unavailable. Try again.", { connect: TRITONAI_CONNECT_NAME }))
          : relayRequestFailureDetail(current);
      }
      if (current.status === 504)
        return m(msg("{connect} timed out. Try again.", { connect: TRITONAI_CONNECT_NAME }));
      if ((current.status ?? 0) >= 500)
        return m(msg("{connect} is unavailable. Try again.", { connect: TRITONAI_CONNECT_NAME }));
      return relayRequestFailureDetail(current);
    }
    current = current.cause;
  }
  return null;
}
