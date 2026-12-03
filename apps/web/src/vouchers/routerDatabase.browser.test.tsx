import type { RouterDatabaseStatus, RouterProfile } from "@madar/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import { LOCALE_KEY } from "../locale";
import { voucherClient } from "./client";
import { RouterDatabaseSettings } from "./routerDatabase";

const router: RouterProfile = {
  id: "test",
  name: "Test",
  host: "127.0.0.1",
  port: 8728,
  transport: "tcp",
  username: "admin",
  color: "blue",
  icon: "router",
  label: "",
};
const copied = (
  transport: RouterDatabaseStatus["transport"],
  ftpFallback: RouterDatabaseStatus["ftpFallback"],
): RouterDatabaseStatus => ({
  job: null,
  scheduledAt: null,
  capturedAt: "2026-11-24T08:00:00Z",
  capturedBusy: false,
  result: null,
  checkedAt: "2026-11-24T08:03:00Z",
  outcome: "accepted",
  failure: null,
  paused: false,
  retryAt: null,
  hostKey: null,
  offeredHostKey: null,
  transport,
  ftpFallback,
});
const arabic = () => {
  localStorage.setItem(LOCALE_KEY, "ar");
  return { [Symbol.dispose]: () => localStorage.removeItem(LOCALE_KEY) };
};

it("suggests turning on FTP after a copy fell back to SFTP because FTP is off", async () => {
  using _locale = arabic();
  using _status = vi
    .spyOn(voucherClient, "databaseStatus")
    .mockResolvedValue(copied("sftp", "off"));
  await using screen = await render(<RouterDatabaseSettings router={router} connected />);
  await expect
    .element(
      screen.getByText("خدمة FTP متوقفة على هذا الراوتر، لذا نسخ مدار قاعدة بياناته عبر SFTP."),
    )
    .toBeVisible();
  // Menu paths stay as WinBox shows them, left to right inside the Arabic sentence.
  await expect
    .element(screen.getByText("IP → Services", { exact: true }))
    .toHaveAttribute("dir", "ltr");
  await expect
    .element(screen.getByRole("listitem").filter({ hasText: "System → Users → Groups" }))
    .toHaveTextContent("System → Users → Groups: امنح مجموعة حساب الراوتر صلاحية ftp.");
  expect(screen.container.textContent).not.toContain("الجدار الناري");
});

it("adds the firewall check when FTP failed, and says nothing when FTP was used", async () => {
  using status = vi
    .spyOn(voucherClient, "databaseStatus")
    .mockResolvedValue(copied("sftp", "failed"));
  await using failed = await render(<RouterDatabaseSettings router={router} connected />);
  await expect
    .element(
      failed.getByText("FTP did not work on this router, so Madar copied its database over SFTP."),
    )
    .toBeVisible();
  await expect
    .element(
      failed.getByText("If both are set, check that no firewall rule blocks FTP to the router."),
    )
    .toBeVisible();
  await failed.unmount();
  status.mockResolvedValue(copied("ftp", null));
  await using fast = await render(<RouterDatabaseSettings router={router} connected />);
  await expect.element(fast.getByRole("button", { name: "Update now" })).toBeVisible();
  expect(fast.container.textContent).not.toContain("FTP");
});
