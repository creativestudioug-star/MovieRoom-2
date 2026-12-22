import { useMiniPlayer } from "@/hooks/use-mini-player";
import { VideoPlayer } from "@/components/ms/VideoPlayer";

/**
 * Single persistent VideoPlayer host mounted once in `__root.tsx` ABOVE `<Outlet />`.
 * Because this host stays mounted across route transitions and toggles only `presentationMode`
 * ("full" <-> "mini") with a stable `key={session.sessionId}`, the underlying `<video>` element,
 * HLS.js pipeline, live timestamp, audio, and server-enforced free-preview timer NEVER unmount
 * or reload when minimizing, restoring, or browsing across pages.
 */
export function FloatingMiniPlayer() {
  const {
    session,
    mode,
    minimizePlayer,
    restorePlayer,
    closePlayer,
    handleWatchBack,
    registerController,
  } = useMiniPlayer();

  if (!session) return null;

  return (
    <VideoPlayer
      key={session.sessionId}
      src={session.src}
      fallbackUrl={session.fallbackUrl}
      fallbackUrls={session.fallbackUrls}
      movieId={session.movieId}
      externalMovieId={session.externalMovieId}
      alternateAudioSources={session.alternateAudioSources}
      qualitySources={session.qualitySources}
      maxAutoResolution={session.maxAutoResolution}
      subtitleTracks={session.subtitleTracks}
      title={session.title}
      subtitle={session.subtitle}
      poster={session.poster}
      startAt={session.startAt}
      subtitleUrl={session.subtitleUrl}
      subtitleLabel={session.subtitleLabel}
      onProgress={session.onProgress}
      onSourceExpired={session.onSourceExpired}
      next={session.next}
      nextHref={session.nextHref}
      preview={session.preview}
      backTo={session.backTo}
      watchUrl={session.watchUrl}
      downloadTarget={session.downloadTarget}
      directDownload={session.directDownload}
      isLive={session.isLive}
      telemetryContext={session.telemetryContext}
      watchHistoryMeta={session.watchHistoryMeta}
      presentationMode={mode}
      onMinimize={() => minimizePlayer()}
      onRestore={restorePlayer}
      onCloseMini={() => closePlayer()}
      onBack={handleWatchBack}
      onRegisterController={registerController}
    />
  );
}
