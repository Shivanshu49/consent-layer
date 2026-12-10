/**
 * The page's one polite announcer, for changes the person did not cause (a poll found something
 * new). What they caused gets focus instead; errors use role="alert" where they appear.
 */
export function LiveRegion({ message }: { message: string }) {
  return (
    <p role="status" className="sr-only">
      {message}
    </p>
  );
}
