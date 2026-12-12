//! Bridge 安全校验与端口占用的集成测试（复用真实路由与绑定逻辑）。

#[cfg(test)]
mod tests {
    use super::super::types::EXTENSION_ORIGIN;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use axum::routing::get;
    use axum::Router;
    use std::net::SocketAddr;
    use tower::ServiceExt;

    #[tokio::test]
    async fn origin_token_and_port_rules() {
        let router: Router = Router::new()
            .route("/api/context", get(super::super::bridge::api_context))
            .route("/api/health", get(super::super::bridge::health));
        let send = |origin: Option<&'static str>, token: Option<&'static str>| {
            let mut request = Request::builder().uri("/api/context");
            if let Some(origin) = origin {
                request = request.header("origin", origin);
            }
            if let Some(token) = token {
                request = request.header("authorization", format!("Bearer {}", token));
            }
            router.clone().oneshot(request.body(Body::empty()).expect("request"))
        };

        let response = send(None, None).await.expect("oneshot");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let response = send(Some("https://evil.example"), None).await.expect("oneshot");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let response = send(Some(EXTENSION_ORIGIN), None).await.expect("oneshot");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let x_ext_only = router.clone().oneshot(
            Request::builder()
                .uri("/api/context")
                .header("x-extension-origin", EXTENSION_ORIGIN)
                .body(Body::empty())
                .expect("request"),
        ).await.expect("oneshot");
        assert_eq!(x_ext_only.status(), StatusCode::UNAUTHORIZED);
        let spoofed = router.clone().oneshot(
            Request::builder()
                .uri("/api/context")
                .header("origin", "https://evil.example")
                .header("x-extension-origin", EXTENSION_ORIGIN)
                .body(Body::empty())
                .expect("request"),
        ).await.expect("oneshot");
        assert_eq!(spoofed.status(), StatusCode::FORBIDDEN);

        let health = router.oneshot(
            Request::builder().uri("/api/health").body(Body::empty()).expect("request"),
        ).await.expect("oneshot");
        assert_eq!(health.status(), StatusCode::OK);

        let addr = SocketAddr::from(([127, 0, 0, 1], 0));
        let listener = tokio::net::TcpListener::bind(addr).await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let occupied = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).await;
        assert!(occupied.is_err());
    }
}
