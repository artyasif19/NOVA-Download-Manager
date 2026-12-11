/**
 * NOVA Download Manager - BDIX / HTTP / FTP Directory Browser
 * Parses HTML directory listings (Apache, Nginx autoindex, HFS, Caddy, BDIX servers)
 * and FTP/FTPS directory listings for batch folder browsing and downloading.
 */

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::convert::TryFrom;
use std::net::ToSocketAddrs;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectoryEntry {
    pub name: String,
    pub url: String,
    pub is_dir: bool,
    pub size_bytes: Option<u64>,
    pub size_label: Option<String>,
    pub extension: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectoryListing {
    pub current_url: String,
    pub parent_url: Option<String>,
    pub protocol: String,
    pub entries: Vec<DirectoryEntry>,
    pub total_files: usize,
    pub total_dirs: usize,
}

pub fn is_private_or_local_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".local") || lower.ends_with(".lan") {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_private() || v4.is_loopback() || v4.is_link_local()
            }
            std::net::IpAddr::V6(v6) => v6.is_loopback(),
        };
    }
    false
}

pub fn ensure_url_scheme(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'').trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("magnet:")
        || lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("ftp://")
        || lower.starts_with("ftps://")
        || lower.starts_with("sftp://")
    {
        return trimmed.to_string();
    }
    // Check host[:port] without scheme
    let host_port = trimmed
        .split('/')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .rsplit('@')
        .next()
        .unwrap_or("");
    let (host, port) = match host_port.rsplit_once(':') {
        Some((h, p)) => (h, p.parse::<u16>().ok()),
        None => (host_port, None),
    };
    if port == Some(21) {
        format!("ftp://{}", trimmed)
    } else if port == Some(22) {
        format!("sftp://{}", trimmed)
    } else if is_private_or_local_host(host) || host.parse::<std::net::IpAddr>().is_ok() {
        format!("http://{}", trimmed)
    } else {
        format!("https://{}", trimmed)
    }
}

pub fn normalize_http_url(raw: &str) -> String {
    let with_scheme = ensure_url_scheme(raw);
    let trimmed = with_scheme.trim();
    // Many BDIX servers expose URLs with raw spaces
    if let Some((base, frag)) = trimmed.split_once('#') {
        format!("{}#{}", base.replace(' ', "%20"), frag)
    } else {
        trimmed.replace(' ', "%20")
    }
}

pub fn percent_decode_str(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn decode_html_entities(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
}

fn compute_parent_url(parsed: &url::Url) -> Option<String> {
    let path = parsed.path();
    if path.is_empty() || path == "/" {
        return None;
    }
    let trimmed = path.trim_end_matches('/');
    if let Some(pos) = trimmed.rfind('/') {
        let mut parent = parsed.clone();
        let new_path = if pos == 0 {
            "/".to_string()
        } else {
            format!("{}/", &trimmed[..pos])
        };
        parent.set_path(&new_path);
        parent.set_query(None);
        return Some(parent.to_string());
    }
    None
}

fn parse_human_size_hint(context_after_link: &str) -> (Option<u64>, Option<String>) {
    // Look at the current line / table row after </a> for size hints like "1.4G", "420M", "12.3 MB", "1048576"
    let stripped = strip_html_tags(context_after_link);
    for token in stripped.split_whitespace() {
        let t = token.trim_matches(|c: char| c == ',' || c == '|' || c == '(' || c == ')');
        if t.is_empty() || t == "-" {
            continue;
        }
        let upper = t.to_ascii_uppercase();
        if let Some(num_str) = upper.strip_suffix("GB").or_else(|| upper.strip_suffix('G')) {
            if let Ok(v) = num_str.parse::<f64>() {
                return (Some((v * 1024.0 * 1024.0 * 1024.0) as u64), Some(t.to_string()));
            }
        } else if let Some(num_str) = upper.strip_suffix("MB").or_else(|| upper.strip_suffix('M')) {
            if let Ok(v) = num_str.parse::<f64>() {
                return (Some((v * 1024.0 * 1024.0) as u64), Some(t.to_string()));
            }
        } else if let Some(num_str) = upper.strip_suffix("KB").or_else(|| upper.strip_suffix('K')) {
            if let Ok(v) = num_str.parse::<f64>() {
                return (Some((v * 1024.0) as u64), Some(t.to_string()));
            }
        } else if upper.chars().all(|c| c.is_ascii_digit()) && upper.len() >= 4 && upper.len() <= 13 {
            // Avoid matching 4-digit years like 2024 or 2025 unless > 2100
            if let Ok(v) = upper.parse::<u64>() {
                if v > 2100 || upper.len() >= 5 {
                    return (Some(v), Some(format_bytes_short(v)));
                }
            }
        }
    }
    (None, None)
}

fn format_bytes_short(bytes: u64) -> String {
    if bytes >= 1024 * 1024 * 1024 {
        format!("{:.2} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    } else if bytes >= 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{} B", bytes)
    }
}

fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => {
                in_tag = true;
                out.push(' ');
            }
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    decode_html_entities(&out)
}

/// Parse HTML index listing (Apache, Nginx autoindex, HFS, Caddy, BDIX servers like http://172.16.50.7/)
pub fn parse_html_directory(html: &str, base_url: &str) -> Result<DirectoryListing, String> {
    let parsed_base = url::Url::parse(base_url).map_err(|e| format!("Invalid URL: {}", e))?;
    let parent_url = compute_parent_url(&parsed_base);

    let lower = html.to_ascii_lowercase();
    let mut entries: Vec<DirectoryEntry> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();

    let mut search_pos = 0usize;
    while let Some(rel_idx) = lower[search_pos..].find("<a ") {
        let tag_start = search_pos + rel_idx;
        let tag_end_rel = match lower[tag_start..].find('>') {
            Some(i) => i,
            None => break,
        };
        let tag_end = tag_start + tag_end_rel;
        let tag_str = &html[tag_start..=tag_end];
        let tag_lower = &lower[tag_start..=tag_end];

        search_pos = tag_end + 1;

        let href_val = extract_href_attr(tag_str, tag_lower);
        let href_raw = match href_val {
            Some(h) => decode_html_entities(h.trim()),
            None => continue,
        };

        if href_raw.is_empty()
            || href_raw.starts_with('#')
            || href_raw.starts_with('?')
            || href_raw.starts_with("javascript:")
            || href_raw.starts_with("mailto:")
        {
            continue;
        }

        // Extract inner text up to </a>
        let close_rel = lower[search_pos..].find("</a>");
        let (inner_text, after_link_slice) = if let Some(c_rel) = close_rel {
            let text_raw = &html[search_pos..search_pos + c_rel];
            let after_start = search_pos + c_rel + 4;
            let after_end = (after_start + 180).min(html.len());
            let line_end = html[after_start..after_end]
                .find('\n')
                .map(|n| after_start + n)
                .or_else(|| html[after_start..after_end].find("</tr>").map(|n| after_start + n))
                .unwrap_or(after_end);
            (strip_html_tags(text_raw).trim().to_string(), &html[after_start..line_end])
        } else {
            (String::new(), "")
        };

        let lower_text = inner_text.to_ascii_lowercase();
        if href_raw == "../"
            || href_raw == ".."
            || href_raw == "./"
            || href_raw == "."
            || lower_text.contains("parent directory")
            || href_raw == "/"
        {
            continue;
        }

        let normalized_href = normalize_http_url(&href_raw);
        let resolved = match parsed_base.join(&normalized_href) {
            Ok(u) => u,
            Err(_) => continue,
        };

        // Ignore query-only sort links on the same directory
        if resolved.path() == parsed_base.path() && resolved.query().is_some() {
            continue;
        }
        // Ignore self-link
        if resolved.as_str().trim_end_matches('/') == parsed_base.as_str().trim_end_matches('/') {
            continue;
        }
        // Only follow HTTP/HTTPS/FTP links
        if !matches!(resolved.scheme(), "http" | "https" | "ftp" | "ftps") {
            continue;
        }

        let resolved_str = resolved.to_string();
        if !seen_urls.insert(resolved_str.clone()) {
            continue;
        }

        let is_dir = resolved.path().ends_with('/')
            || href_raw.ends_with('/')
            || (resolved.path().split('/').last().map(|s| !s.contains('.')).unwrap_or(false)
                && !resolved_str.contains('?'));

        // Apache/Nginx often truncate long anchor text with "..>" — prefer decoded URL segment in that case
        let is_truncated_label = inner_text.ends_with("..>") || inner_text.ends_with("...");
        let mut display_name = if !inner_text.is_empty()
            && !is_truncated_label
            && !inner_text.eq_ignore_ascii_case("download")
            && inner_text.len() <= 200
        {
            inner_text.trim_end_matches('/').to_string()
        } else {
            let last_seg = resolved
                .path()
                .trim_end_matches('/')
                .split('/')
                .last()
                .unwrap_or("item");
            percent_decode_str(last_seg)
        };

        if display_name.is_empty() {
            display_name = percent_decode_str(resolved.path());
        }

        let (size_bytes, size_label) = if is_dir {
            (None, None)
        } else {
            parse_human_size_hint(after_link_slice)
        };

        let extension = if !is_dir {
            std::path::Path::new(&display_name)
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
        } else {
            None
        };

        entries.push(DirectoryEntry {
            name: display_name,
            url: resolved_str,
            is_dir,
            size_bytes,
            size_label,
            extension,
        });
    }

    // Sort directories first, then files alphabetically
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    let total_dirs = entries.iter().filter(|e| e.is_dir).count();
    let total_files = entries.len() - total_dirs;

    Ok(DirectoryListing {
        current_url: parsed_base.to_string(),
        parent_url,
        protocol: parsed_base.scheme().to_string(),
        entries,
        total_files,
        total_dirs,
    })
}

fn extract_href_attr<'a>(tag: &'a str, tag_lower: &str) -> Option<&'a str> {
    let idx = tag_lower.find("href=")?;
    let rest = &tag[idx + 5..];
    let trimmed = rest.trim_start();
    if let Some(after_q) = trimmed.strip_prefix('"') {
        let end = after_q.find('"')?;
        Some(&after_q[..end])
    } else if let Some(after_q) = trimmed.strip_prefix('\'') {
        let end = after_q.find('\'')?;
        Some(&after_q[..end])
    } else {
        let end = trimmed
            .find(|c: char| c.is_whitespace() || c == '>')
            .unwrap_or(trimmed.len());
        Some(&trimmed[..end])
    }
}

pub async fn browse_http_directory(
    url: &str,
    headers: Option<HashMap<String, String>>,
    cookies: Option<String>,
) -> Result<DirectoryListing, String> {
    let norm = normalize_http_url(url);
    let parsed = url::Url::parse(&norm).map_err(|e| format!("Invalid URL: {}", e))?;
    let host = parsed.host_str().unwrap_or("");
    let use_direct = is_private_or_local_host(host);

    let mut builder = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36")
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::limited(10));

    if use_direct {
        builder = builder.no_proxy().danger_accept_invalid_certs(true);
    } else {
        builder = builder.proxy(reqwest::Proxy::custom(|_url| {
            crate::net_config::current_proxy().and_then(|p| reqwest::Url::parse(&p).ok())
        }));
    }

    let client = builder.build().map_err(|e| e.to_string())?;
    let mut req = client.get(&norm);
    if let Some(hdrs) = headers {
        for (k, v) in hdrs {
            if let Ok(val) = reqwest::header::HeaderValue::from_str(&v) {
                req = req.header(&k, val);
            }
        }
    }
    if let Some(ck) = cookies {
        req = req.header("Cookie", ck);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("Failed to connect to {}: {}", norm, e))?;

    if !resp.status().is_success() {
        return Err(format!("Server returned HTTP {} for {}", resp.status(), norm));
    }

    let final_url = resp.url().to_string();
    let html = resp
        .text()
        .await
        .map_err(|e| format!("Failed to read directory HTML: {}", e))?;

    parse_html_directory(&html, &final_url)
}

pub fn browse_ftp_directory_blocking(
    url: &str,
    username: Option<&str>,
    password: Option<&str>,
) -> Result<DirectoryListing, String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("Invalid FTP URL: {}", e))?;
    let is_ftps = parsed.scheme().eq_ignore_ascii_case("ftps");
    let host = parsed
        .host_str()
        .ok_or_else(|| "Missing host in FTP URL".to_string())?;
    let port = parsed.port().unwrap_or(21);

    let user = username
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| parsed.username());
    let pass = password
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| parsed.password().unwrap_or(""));

    let auth_user = if user.is_empty() { "anonymous" } else { user };
    let auth_pass = if user.is_empty() {
        "anonymous@nova"
    } else {
        pass
    };

    let sock_addr = format!("{}:{}", host, port)
        .to_socket_addrs()
        .map_err(|e| format!("DNS resolution failed for {}:{}: {}", host, port, e))?
        .next()
        .ok_or_else(|| format!("No IP address resolved for {}:{}", host, port))?;

    let raw_path = percent_decode_str(parsed.path());
    let ftp_path = if raw_path.is_empty() {
        "/".to_string()
    } else {
        raw_path
    };

    let lines: Vec<String> = if is_ftps {
        let mut stream = suppaftp::NativeTlsFtpStream::connect_timeout(sock_addr, Duration::from_secs(15))
            .map_err(|e| format!("FTPS connection failed for {}:{}: {}", host, port, e))?;
        let connector = suppaftp::NativeTlsConnector::from(
            suppaftp::native_tls::TlsConnector::builder()
                .danger_accept_invalid_certs(true)
                .build()
                .map_err(|e| format!("TLS init failed: {}", e))?,
        );
        stream = stream
            .into_secure(connector, host)
            .map_err(|e| format!("FTPS TLS upgrade failed: {}", e))?;
        stream
            .login(auth_user, auth_pass)
            .map_err(|e| format!("FTPS login failed: {}", e))?;
        let _ = stream.transfer_type(suppaftp::types::FileType::Binary);
        let list_res = stream
            .list(Some(&ftp_path))
            .or_else(|_| stream.list(None))
            .map_err(|e| format!("FTPS LIST failed for '{}': {}", ftp_path, e))?;
        let _ = stream.quit();
        list_res
    } else {
        let mut stream = suppaftp::FtpStream::connect_timeout(sock_addr, Duration::from_secs(15))
            .map_err(|e| format!("FTP connection failed for {}:{}: {}", host, port, e))?;
        stream
            .login(auth_user, auth_pass)
            .map_err(|e| format!("FTP login failed: {}", e))?;
        let _ = stream.transfer_type(suppaftp::types::FileType::Binary);
        let list_res = stream
            .list(Some(&ftp_path))
            .or_else(|_| stream.list(None))
            .map_err(|e| format!("FTP LIST failed for '{}': {}", ftp_path, e))?;
        let _ = stream.quit();
        list_res
    };

    let mut base = parsed.clone();
    if !base.path().ends_with('/') {
        let p = format!("{}/", base.path());
        base.set_path(&p);
    }
    let parent_url = compute_parent_url(&base);

    let mut entries: Vec<DirectoryEntry> = Vec::new();
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("total ") {
            continue;
        }
        if let Ok(f) = suppaftp::list::File::try_from(trimmed) {
            let name = f.name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            let is_dir = f.is_directory();
            let encoded_seg = name.replace(' ', "%20");
            let child_href = if is_dir {
                format!("{}/", encoded_seg)
            } else {
                encoded_seg
            };
            let full_url = base
                .join(&child_href)
                .map(|u| u.to_string())
                .unwrap_or_else(|_| format!("{}{}", base, child_href));
            let size = if is_dir { None } else { Some(f.size() as u64) };
            let ext = if !is_dir {
                std::path::Path::new(&name)
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.to_ascii_lowercase())
            } else {
                None
            };
            entries.push(DirectoryEntry {
                name,
                url: full_url,
                is_dir,
                size_bytes: size,
                size_label: size.map(format_bytes_short),
                extension: ext,
            });
        }
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    let total_dirs = entries.iter().filter(|e| e.is_dir).count();
    let total_files = entries.len() - total_dirs;

    Ok(DirectoryListing {
        current_url: base.to_string(),
        parent_url,
        protocol: if is_ftps { "ftps".to_string() } else { "ftp".to_string() },
        entries,
        total_files,
        total_dirs,
    })
}
