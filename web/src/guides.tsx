import { createRoot } from "react-dom/client";
import { GuidePage } from "@/pages/GuidePage";
import "./index.css";

const root = document.getElementById("root")!;
createRoot(root).render(<GuidePage api={root.dataset.guide === "api"} />);
