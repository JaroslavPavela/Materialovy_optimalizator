import { CalculatePanel } from '../ui/CalculatePanel.tsx';
import { ExportPanel } from '../ui/ExportPanel.tsx';
import { FileDrop } from '../ui/FileDrop.tsx';
import { Logo } from '../ui/Logo.tsx';
import { PartsTable } from '../ui/PartsTable.tsx';
import { PlanView } from '../ui/PlanView.tsx';
import { ProjectPanel } from '../ui/ProjectPanel.tsx';
import { ResultSummary } from '../ui/ResultSummary.tsx';
import { SheetSettings } from '../ui/SheetSettings.tsx';

export function App() {
  return (
    <div className="app">
      <header className="app-header">
        {/* Podkres „výkresový list“ z design systému: mřížka, zóny a pruh nahoře. */}
        <div className="sheet-head">
          <div className="zones-top" aria-hidden="true">
            <span>1</span>
            <span>2</span>
            <span>3</span>
            <span>4</span>
          </div>
          <div className="zones-left" aria-hidden="true">
            <span>A</span>
            <span>B</span>
            <span>C</span>
          </div>
          <div className="brand">
            <Logo height={56} />
            <div>
              <h1>Materiálový optimalizátor</h1>
              <p className="desc">
                Nářezové plány pro CNC <b>·</b> CSV, DXF a DWG <b>·</b> export pro CAM
              </p>
            </div>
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
