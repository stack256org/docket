"use client";

import { useEffect } from "react";
import {
  replyElementId,
  reportWhenSeen,
  watchOnScreen,
} from "@/lib/tickets/report-when-seen";

/** Tells Docket the customer has had the newest unseen support reply on screen,
 * and names every unseen one the page rendered (`commentIds`, oldest first).
 * Runs only in the browser, never on server render, so a mail scanner
 * prefetching the portal link records nothing. Renders nothing. */
export function SeenReporter({
  ticketId,
  token,
  commentIds,
}: {
  ticketId: string;
  token: string;
  commentIds: string[];
}) {
  // Every live refresh passes a new array; a string only changes with the ids,
  // so an unrelated refresh does not restart the timer or report again.
  const idList = commentIds.join(",");

  useEffect(() => {
    const ids = idList.split(",");
    const reply = document.getElementById(replyElementId(ids.at(-1) ?? ""));
    if (!reply) {
      return;
    }
    return reportWhenSeen({
      doc: document,
      watch: (onChange) => watchOnScreen(reply, onChange),
      report: async () => {
        const res = await fetch(`/api/tickets/${ticketId}/seen`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token, commentIds: ids }),
          keepalive: true,
        });
        return res.ok;
      },
    });
  }, [ticketId, token, idList]);

  return null;
}
