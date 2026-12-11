/**
 * A polite announcer, for changes the person did not cause (a poll found something new). What they
 * caused gets focus instead; errors use role="alert" where they appear. Each page has one; the kill
 * switch bar has its own. A new `id` replaces the text node even when the words are the same, so a
 * second announcement of the same text is still read out.
 */
export function LiveRegion({ message, id }: { message: string; id?: number }) {
  return (
    <p role="status" className="sr-only">
      <span key={id}>{message}</span>
    </p>
  );
}
