import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
import KeyGate from './KeyGate.jsx';
import './styles/globals.css';

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <KeyGate>
      <App />
    </KeyGate>
  </React.StrictMode>
);
