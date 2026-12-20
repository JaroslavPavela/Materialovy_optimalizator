import { CalculatePanel } from '../ui/CalculatePanel.tsx';
import { ExportPanel } from '../ui/ExportPanel.tsx';
import { FileDrop } from '../ui/FileDrop.tsx';
import { Logo } from '../ui/Logo.tsx';
import { PartsTable } from '../ui/PartsTable.tsx';
import { PlanView } from '../ui/PlanView.tsx';
import { ProjectPanel } from '../ui/ProjectPanel.tsx';
import { ResultSummary } from '../ui/ResultSummary.tsx';
import { SheetSettings } from '../ui/SheetSettings.tsx';

const COLUMNS = ['1', '2', '3', '4', '5', '6'];
const ROWS = ['A', 'B', 'C', 'D', 'E', 'F'];

function Zones({ className, labels }: { className: string; labels: string[] }) {
  return (
    <div className={`zones ${className}`} aria-hidden="true">
      {labels.map((l) => (
        <span key={l}>{l}</span>
      ))}
    </div>
  );
}

export function App() {
  return (
    <div className="app">
      {/* Podkres „výkresový list“ z design systému: mřížka, zóny v okraji stránky
          a list s rámem, ve kterém je hlavička i obsah. */}
      <div className="drawing">
        <div className="drawing-format">
          <Zones className="zones-top" labels={COLUMNS} />
          <Zones className="zones-bottom" labels={COLUMNS} />
          <Zones className="zones-left" labels={ROWS} />
          <Zones className="zones-right" labels={ROWS} />
          <div className="drawing-sheet">
            <header className="app-header">
              <div className="brand">
                <Logo height={56} />
                <div>
                  <h1>Materiálový optimalizátor</h1>
                  <p className="desc">
                    Nářezové plány pro CNC <b>·</b> CSV, DXF a DWG <b>·</b> export pro CAM
                  </p>
                </div>
              </div>
            </header>
            <main className="layout">
              <ProjectPanel />
              <FileDrop />
              <PartsTable />
              <SheetSettings />
              <CalculatePanel />
              <ResultSummary />
              <PlanView />
              <ExportPanel />
            </main>
          </div>
        </div>
      </div>
      <footer className="app-footer">
        <div className="brand">
          <Logo variant="tmave" height={40} title="" />
          <p className="desc">
            automatizace <b>·</b> digitalizace <b>·</b> optimalizace
          </p>
        </div>
        <p className="credit">Vytvořil Jaroslav Pavela s Claude Code 2026</p>
      </footer>
    </div>
  );
}
