import "./globals.css";

export const metadata = { title: "Weekly café review", description: "Review weekly stock counts and recipe usage." };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
