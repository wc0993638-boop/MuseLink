import "./lib/webkit";
import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";

const root = document.getElementById("root") as HTMLElement;

// 悬浮图标窗口（index.html?float=1）只渲染小乖头像球，背景保持透明；
// 主窗口渲染完整界面。两者互不加载对方组件。
if (new URLSearchParams(window.location.search).has("float")) {
  document.documentElement.style.background = "transparent";
  document.body.style.background = "transparent";
  root.style.background = "transparent";
  void import("./components/float-ball").then(({ default: FloatBall }) => {
    ReactDOM.createRoot(root).render(
      <React.StrictMode>
        <FloatBall />
      </React.StrictMode>,
    );
  });
} else {
  void import("./App").then(({ default: App }) => {
    ReactDOM.createRoot(root).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
  });
}
