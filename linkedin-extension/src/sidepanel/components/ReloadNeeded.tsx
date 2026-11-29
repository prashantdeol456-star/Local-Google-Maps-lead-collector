import manifest from "../../../manifest.json";

// After an update Chrome shows the new side panel at once, but keeps running the old background
// until the extension is reloaded: the old background does not know the new options and does the
// wrong thing (e.g. opens Google Maps for "Sulekha"). getManifest() is what Chrome has loaded,
// manifest.json is what this panel was built with.

/** The version Chrome still runs, when it is not this panel's; null when all is well. */
export function staleVersion(loaded: string = chrome.runtime.getManifest().version, built: string = manifest.version): string | null {
  return loaded === built ? null : loaded;
}

export function ReloadNeeded({ loaded }: { loaded: string }) {
  return (
    <main className="panel">
      <section className="card form">
        <h2>Reload needed</h2>
        <p>
          The extension was updated to version {manifest.version}, but Chrome still runs the old one ({loaded}). Until it is reloaded it would do the wrong thing.
        </p>
        <p className="hint">A running job is interrupted; what was collected so far is kept. After reloading, click the extension icon again.</p>
        <button type="button" className="btn btn--primary" onClick={() => chrome.runtime.reload()}>
          Reload the extension
        </button>
      </section>
    </main>
  );
}
