import { useEffect, useRef } from "react";

/**
 * Lets the result of `work` through only while this screen is still there. A passkey prompt that
 * comes after the user left action A for action B would approve A.
 */
export function useWhileShown() {
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => void (gone.current = true);
  }, []);
  return async <T>(work: Promise<T>): Promise<T> => {
    const done = await work;
    if (gone.current)
      throw new DOMException("This screen is closed.", "AbortError");
    return done;
  };
}
