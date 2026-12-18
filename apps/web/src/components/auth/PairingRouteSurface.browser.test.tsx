import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({ connect: vi.fn() }));
const pairing = vi.hoisted(() => ({
  token: null as string | null,
  submit: vi.fn(),
  strip: vi.fn(),
}));

vi.mock("../../connection/onboarding", () => ({ connectPairing: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.connect }));
vi.mock("../../environments/primary", () => ({
  peekPairingTokenFromUrl: () => pairing.token,
  stripPairingTokenFromUrl: pairing.strip,
  submitServerAuthCredential: pairing.submit,
}));
vi.mock("../../hostedPairing", () => ({
  readHostedPairingRequest: () => ({ host: "backend.example.com", token: "one-time", label: "" }),
}));

import { HostedPairingRouteSurface, PairingRouteSurface } from "./PairingRouteSurface";

function resetPairing() {
  pairing.token = null;
  pairing.submit.mockReset().mockResolvedValue(undefined);
  pairing.strip.mockReset().mockImplementation(() => {
    pairing.token = null;
  });
}

it("sends a link's pairing token only after the user confirms the backend", async () => {
  resetPairing();
  state.connect.mockReset();
  state.connect.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(<HostedPairingRouteSurface />);

  await expect.element(screen.getByText("https://backend.example.com")).toBeVisible();
  expect(state.connect).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Add backend" }).click();
  await vi.waitFor(() =>
    expect(state.connect).toHaveBeenCalledExactlyOnceWith({
      host: "backend.example.com",
      pairingCode: "one-time",
    }),
  );
});

it("pairs late links without a reload and never replays an already submitted URL token", async () => {
  resetPairing();
  const authenticated = vi.fn();
  await using screen = await render(
    <PairingRouteSurface
      auth={{
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "session",
      }}
      onAuthenticated={authenticated}
    />,
  );
  expect(screen.container.textContent).toContain("Pair");
  expect(pairing.submit).not.toHaveBeenCalled();
  const navigate = async (token: string) => {
    await act(() => {
      pairing.token = token;
      window.dispatchEvent(new Event("hashchange"));
    });
  };
  await navigate("first-one-time-token");
  await vi.waitFor(() =>
    expect(pairing.submit).toHaveBeenCalledExactlyOnceWith("first-one-time-token"),
  );
  await vi.waitFor(() => expect(authenticated).toHaveBeenCalledTimes(1));
  await navigate("first-one-time-token");
  expect(pairing.submit).toHaveBeenCalledTimes(1);
  await navigate("fresh-one-time-token");
  await vi.waitFor(() => expect(pairing.submit).toHaveBeenLastCalledWith("fresh-one-time-token"));
  await vi.waitFor(() => expect(authenticated).toHaveBeenCalledTimes(2));
  expect(pairing.strip).toHaveBeenCalledTimes(2);
});
