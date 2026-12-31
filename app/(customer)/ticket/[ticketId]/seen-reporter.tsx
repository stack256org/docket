"use client";

import { useEffect } from "react";
import {
  replyElementId,
  reportWhenSeen,
  watchOnScreen,
} from "@/lib/tickets/report-when-seen";

/** Tells Docket the customer has had the newest support reply on screen. Runs
 * only in the browser, never on server render, so a mail scanner prefetching
 * the portal link records nothing. Renders nothing. */
export function SeenReporter({
  ticketId,
  token,
  commentId,
}: {
  ticketId: string;
  token: string;
  commentId: string;
}) {
  useEffect(() => {
    const reply = document.getElementById(replyElementId(commentId));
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
          body: JSON.stringify({ token, commentId }),
          keepalive: true,
        });
        return res.ok;
      },
    });
  }, [ticketId, token, commentId]);

  return null;
}
