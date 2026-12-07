import { PROTOCOL_VERSION } from '@cc-agent/protocol';

export function App() {
  return (
    <main style={{ padding: 24, fontFamily: 'Inter, -apple-system, sans-serif' }}>
      <h1>CC-AGENT</h1>
      <p>Protocol v{PROTOCOL_VERSION}</p>
    </main>
  );
}
