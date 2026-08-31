import App from '@/components/App';

// The whole app is one client-side page: discovery, pairing and transfer all
// happen in the browser, and the server never sees a byte of anyone's files.
export default function Page() {
  return <App />;
}
