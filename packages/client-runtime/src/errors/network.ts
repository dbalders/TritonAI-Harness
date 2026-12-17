import { msg } from "gt-i18n";

// TritonAI rebrands the tunnel as "TritonAI Connect" (`TRITONAI_CONNECT_NAME`). The name is literal
// rather than a msg() variable because callers interpolate and regex-match this English text.
export const NETWORK_BLOCKING_HINT = msg(
  "Your DNS or firewall may be blocking TritonAI Connect. Try another network, such as a different Wi-Fi or mobile data.",
);

/** For a host that stopped answering on an open connection, so the network path was already working. */
export const UNRESPONSIVE_HOST_HINT = msg("It may be overloaded, asleep, or off the network.");
