import { applyAccentTheme } from "@/components/button";
import { registerPwa } from "@/lib/registerPwa";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";

applyAccentTheme();
window.addEventListener("storage",event=>{if(event.key==='lime-accent-color'||event.key===null)applyAccentTheme()});
createRoot(document.getElementById("root")!).render(<App />);
registerPwa();
