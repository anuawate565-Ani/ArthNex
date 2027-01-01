import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ArthNex | AI-Powered Financial Intelligence",
  description:
    "Track MSME 45-day statutory payment deadlines, protect Sec. 37(2)(g) / 43B(h) tax deductions, and optimize March 31 cash flow.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-[#060918] text-[#F8FAFC] antialiased selection:bg-[#7C3AED]/35 selection:text-white">
        {children}
      </body>
    </html>
  );
}
