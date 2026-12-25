use super::*;

const NODE: &str = include_str!(concat!(env!("OUT_DIR"), "/roots.pem"));

unsafe extern "C" {
    fn X509_check_ca(cert: *mut ssl::X509) -> i32;
}

fn reach(host: &str, server_name: &str) -> String {
    roots(&Fields {
        name: "Books".into(),
        host: host.into(),
        server_name: server_name.into(),
        port: 5432,
        user: "analyst".into(),
        database: "books".into(),
        tls: Tls::VerifyFull,
    })
}

#[test]
fn a_provider_vouches_for_its_own_names_alone() {
    let amazon = include_str!("../../roots/rds.amazonaws.com.pem");
    let direct = include_str!("../../roots/supabase.co.pem");
    let pooled = include_str!("../../roots/supabase.com.pem");
    let own = "books.abc.eu-west-1.rds.amazonaws.com";
    let project = "db.abcdefghijklmnopqrst.supabase.co";
    for (host, server_name, pem) in [
        (own, "", amazon),
        ("Books.abc.EU-WEST-1.RDS.AmazonAWS.com", "", amazon),
        ("books.abc.eu-west-1.rds.amazonaws.com.", "", amazon),
        ("localhost", own, amazon),
        ("127.0.0.1", own, amazon),
        (project, "", direct),
        ("127.0.0.1", project, direct),
        ("aws-0-eu-west-1.pooler.supabase.com", "", pooled),
    ] {
        let expected = format!("{NODE}\n{pem}");
        assert!(reach(host, server_name) == expected, "{host} {server_name}");
    }
    for (host, server_name) in [
        ("db.example.com", ""),
        ("localhost", ""),
        ("127.0.0.1", ""),
        // The name on the certificate decides, not the route.
        (own, "db.example.com"),
        ("rds.amazonaws.com", ""),
        ("books-rds.amazonaws.com", ""),
        ("books.abc.rds.amazonaws.com.example.com", ""),
        ("books.abc.rds.amazonaws.com.cn", ""),
        ("supabase.co", ""),
        ("db.booksupabase.co", ""),
        ("db.abcdefghijklmnopqrst.supabase.co.example.com", ""),
        ("pooler.supabase.com.example.com", ""),
    ] {
        assert!(reach(host, server_name) == NODE, "{host} {server_name}");
    }
}

#[test]
fn a_proposed_name_brings_only_its_own_authorities() {
    let published = [["cloud.example.com", "example root"]];
    let names = [
        "instance.cloud.example.com",
        "db.example.com",
        "reader.cloud.example.com",
    ]
    .map(String::from);
    let mut checked = Vec::new();
    let known = trust::scoped_names(&names, &published, |i, roots| {
        assert_eq!(roots, format!("{NODE}\nexample root"));
        checked.push(i);
        Some(ssl::X509_V_OK)
    })
    .unwrap()
    .unwrap();
    assert_eq!(checked, [0, 2]);
    assert_eq!(known, [&names[0], &names[2]].map(String::from));
    let refused = trust::scoped_names(&names, &published, |_, _| {
        Some(ssl::X509_V_ERR_CERT_HAS_EXPIRED)
    });
    assert_eq!(refused, Some(Err(Cause::Expired)));
}

// The loader and the default security level are those of libpq's own connection.
#[test]
fn every_published_root_loads_and_is_a_strong_authority() {
    for [domain, pem] in PUBLISHED {
        let all = reach(&format!("db.{domain}"), "");
        let count = |text: &str| text.matches("-----BEGIN CERTIFICATE-----").count();
        assert_eq!(count(&all), count(NODE) + count(pem));
        let file = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::write(&file, &all).unwrap();
        let path = CString::new(file.to_str().unwrap()).unwrap();
        unsafe {
            let ctx = ssl::SSL_CTX_new(ssl::TLS_method());
            let loaded = ssl::SSL_CTX_load_verify_locations(ctx, path.as_ptr(), ptr::null());
            std::fs::remove_file(&file).unwrap();
            assert_eq!(loaded, 1);
            let store = ssl::X509_STORE_get0_objects(ssl::SSL_CTX_get_cert_store(ctx)).cast();
            assert_eq!(ssl::OPENSSL_sk_num(store) as usize, count(&all));
            for i in 0..count(&all) as i32 {
                let cert = ssl::X509_OBJECT_get0_X509(ssl::OPENSSL_sk_value(store, i).cast());
                assert_eq!(X509_check_ca(cert), 1, "{domain} {i}");
                // OpenSSL refuses here a key too weak for that level.
                assert_eq!(ssl::SSL_CTX_use_certificate(ctx, cert), 1, "{domain} {i}");
            }
            ssl::SSL_CTX_free(ctx);
        }
    }
}
