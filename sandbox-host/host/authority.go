package main

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"path/filepath"
	"sync"
	"time"
)

// An authority signs certificates for hosts that have a rule. Only sandboxes trust it.
type authority struct {
	certificate *x509.Certificate
	key         crypto.PrivateKey

	mu sync.Mutex
	// By host. A program can ask for any name under a `*.` rule, so there is an end to them.
	leaves map[string]*tls.Certificate
}

const (
	maxLeaves = 1000
	maxHost   = 253
)

func loadAuthority(folder string) (*authority, error) {
	pair, err := tls.LoadX509KeyPair(filepath.Join(folder, "ca.crt"), filepath.Join(folder, "key.pem"))
	if err != nil {
		return nil, err
	}
	return &authority{certificate: pair.Leaf, key: pair.PrivateKey, leaves: map[string]*tls.Certificate{}}, nil
}

// leaf returns a certificate for the host, made at its first use and again before it runs out.
func (a *authority) leaf(host string) (*tls.Certificate, error) {
	if len(host) > maxHost {
		return nil, errInvalid
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	if leaf := a.leaves[host]; leaf != nil && now.AddDate(0, 0, 7).Before(leaf.Leaf.NotAfter) {
		return leaf, nil
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		return nil, err
	}
	template := &x509.Certificate{
		SerialNumber: serial,
		// A host can be longer than a common name may be, so only the list of names has it.
		Subject:  pkix.Name{CommonName: "Cloud SWE sandbox proxy"},
		DNSNames: []string{host},
		// A VM's clock can be behind for a moment after it wakes.
		NotBefore: now.AddDate(0, 0, -1), NotAfter: now.AddDate(0, 0, 90),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, a.certificate, &key.PublicKey, a.key)
	if err != nil {
		return nil, err
	}
	certificate, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	leaf := &tls.Certificate{Certificate: [][]byte{der, a.certificate.Raw}, PrivateKey: key, Leaf: certificate}
	if len(a.leaves) >= maxLeaves {
		clear(a.leaves)
	}
	a.leaves[host] = leaf
	return leaf, nil
}
