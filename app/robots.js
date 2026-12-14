export default function robots() {
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', '/dfs'],
      },
    ],
    sitemap: 'https://oddsondeck.com/sitemap.xml',
  }
}
