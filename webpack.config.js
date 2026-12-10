import path from "node:path";
import { fileURLToPath } from "node:url";
import CopyWebpackPlugin from "copy-webpack-plugin";

const root = path.dirname(fileURLToPath(import.meta.url));

export default (_env, argv = {}) => ({
  entry: "./src/main.jsx",
  output: {
    path: path.resolve(root, "dist"),
    filename: "assets/main.js",
    publicPath: "auto",
    clean: true,
  },
  resolve: {
    extensions: [".js", ".jsx"],
  },
  module: {
    rules: [
      {
        test: /\.jsx?$/,
        exclude: /node_modules/,
        use: {
          loader: "babel-loader",
          options: { presets: [["@babel/preset-react", { runtime: "automatic", development: argv.mode !== "production" }]] },
        },
      },
      {
        test: /\.css$/,
        use: ["style-loader", "css-loader"],
      },
    ],
  },
  plugins: [new CopyWebpackPlugin({ patterns: [{ from: "index.html" }] })],
  watchOptions: {
    ignored: ["**/node_modules/**", "**/dist/**", "**/server/**", "**/.git/**"],
    aggregateTimeout: 500,
  },
  devServer: {
    host: "127.0.0.1",
    port: 5173,
    static: false,
    // No auto-reload: OneDrive sync touches files constantly, and HMR without
    // react-refresh falls back to a full page reload, wiping the dashboard mid-run.
    hot: false,
    liveReload: false,
    webSocketServer: false,
    client: false,
    historyApiFallback: true,
    proxy: [{ context: ["/api/local"], target: "http://127.0.0.1:3001" }],
  },
});
