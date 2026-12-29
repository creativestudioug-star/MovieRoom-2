import { createContext, useContext, type ReactNode } from "react";

const CdnResizingContext = createContext<boolean | undefined>(undefined);

/**
 * Synchronizes the SSR-resolved Cloudflare Image Resizing flag between server rendering
 * and client hydration so non-Cloudflare preview/local hosts never emit /cdn-cgi/image/
 * URLs or trigger hydration mismatches.
 */
export function CdnResizingProvider({
  cfImageResizing,
  children,
}: {
  cfImageResizing: boolean;
  children: ReactNode;
}) {
  return (
    <CdnResizingContext.Provider value={cfImageResizing}>{children}</CdnResizingContext.Provider>
  );
}

export function useCfImageResizingEnabled(): boolean | undefined {
  return useContext(CdnResizingContext);
}
