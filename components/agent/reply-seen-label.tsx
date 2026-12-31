import { CheckIcon, ChecksIcon } from "@phosphor-icons/react/dist/ssr";
import { LocalDateTime } from "@/components/common/local-datetime";
import { replySeenState } from "@/lib/tickets/reply-seen";

/** Under a support reply in the agent thread: whether the customer has seen it.
 * Renders nothing for notes, customer messages and replies from before this was
 * tracked. */
export function ReplySeenLabel({
  comment,
}: {
  comment: Parameters<typeof replySeenState>[0];
}) {
  const state = replySeenState(comment);
  if (state === "none") {
    return null;
  }
  return (
    <p
      className={`mt-2 flex items-center justify-end gap-1 text-xs ${
        state === "seen" ? "text-primary" : "text-base-content-muted"
      }`}
    >
      {state === "seen" ? (
        <>
          <ChecksIcon aria-hidden className="size-3.5" />
          Seen · <LocalDateTime date={comment.customerSeenAt} />
        </>
      ) : (
        <>
          <CheckIcon aria-hidden className="size-3.5" />
          Sent · Not seen yet
        </>
      )}
    </p>
  );
}
