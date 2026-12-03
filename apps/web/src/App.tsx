import { useEffect, useState } from 'react';
import { getAnalyses, type Analysis } from './api';

export function analysisLabel(analysis: Analysis): string {
  return `${analysis.title} — ${analysis.status}`;
}

export function App() {
  const [items, setItems] = useState<Analysis[]>([]);
  const [error, setError] = useState<string>();
  useEffect(() => {
    void getAnalyses()
      .then((page) => setItems(page.items))
      .catch((reason) =>
        setError(
          reason instanceof Error ? reason.message : 'Unable to load analyses',
        ),
      );
  }, []);
  return (
    <main className="legacy-app">
      <header>
        <span>Titan</span>
        <h1>EPUB Verification</h1>
        <p>Existing workspace report viewer.</p>
      </header>
      <section>
        {error && <div className="error">{error}</div>}
        {items.length
          ? items.map((analysis) => (
              <article key={analysis.id}>
                <div>
                  <strong>{analysis.title}</strong>
                  <small>{analysis.sourceType}</small>
                </div>
                <span className={`status ${analysis.status}`}>
                  {analysis.status}
                </span>
                <progress value={analysis.progress} max="100" />
              </article>
            ))
          : !error && <p>No analyses available.</p>}
      </section>
    </main>
  );
}
